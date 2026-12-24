import assert from "node:assert/strict";
import test from "node:test";
import { defineEntity, dto, e, f, op, type AppSpec, type Expr, type FieldDef } from "../examples/toolkit/index.ts";
import { resolveModel } from "../examples/toolkit/internals.ts";
import { base, diagnose, expectClean, expectDiagnostic, Project, Task, taskFields, taskRelations, taskWith, withApp } from "./helpers.ts";

/**
 * Mistakes TypeScript cannot see, because the place takes any expression, any
 * number or any string: a comparison of text with a number, a length below
 * zero, a default outside its own field's limits, a key that points nowhere.
 */

const withTask = (overrides: Parameters<typeof taskWith>[0]): AppSpec =>
  withApp({ entities: { Project, Task: taskWith(overrides) } });

const withRule = (rule: Expr<boolean>): AppSpec => withTask({ invariants: [{ code: "RULE", rule, message: "x" }] });

const withField = (name: string, def: FieldDef): AppSpec => withTask({ fields: { ...taskFields, [name]: def } });

// ---------------------------------------------------------------------------
// Expressions: what is compared, combined and assigned must fit
// ---------------------------------------------------------------------------

test("a value that is no value of the enum is reported with the nearest one", () => {
  const found = expectDiagnostic(withRule(e.eq(e.field("status"), e.lit("opne"))), "EXPR_NOT_AN_ENUM_VALUE", "entities.Task.invariants[0]");
  assert.match(found.hint ?? "", /"open"/);

  expectDiagnostic(withRule(e.inList(e.field("status"), e.list(["open", "closed"]))), "EXPR_NOT_AN_ENUM_VALUE");
  // Every branch counts, not only the last one.
  expectDiagnostic(
    withRule(e.eq(e.field("status"), e.ifElse(e.isNull(e.field("estimate")), e.lit("dne"), e.lit("open")))),
    "EXPR_NOT_AN_ENUM_VALUE",
  );

  expectClean(withRule(e.eq(e.field("status"), e.lit("done"))));
  expectClean(withRule(e.inList(e.field("status"), e.list(["open", "done"]))));
});

test("values of different kinds cannot be compared or combined", () => {
  const compared = expectDiagnostic(withRule(e.eq(e.field("title"), e.lit(3))), "EXPR_TYPE_MISMATCH");
  assert.match(compared.message, /Cannot compare text with a number/);

  // A rule is true or false; a number is neither.
  expectDiagnostic(withRule(e.field<boolean>("estimate")), "EXPR_TYPE_MISMATCH");
  expectDiagnostic(withRule(e.and(e.field<boolean>("title"), e.isNull(e.field("estimate")))), "EXPR_TYPE_MISMATCH");
  expectDiagnostic(withRule(e.gt(e.add(e.field<number>("title"), e.lit(1)), e.lit(0))), "EXPR_TYPE_MISMATCH");
  expectDiagnostic(withRule(e.startsWith(e.field<string>("estimate"), e.lit("x"))), "EXPR_TYPE_MISMATCH");

  expectClean(withRule(e.gte(e.field<number>("estimate"), e.lit(0))));
  expectClean(withRule(e.eq(e.field("projectId"), e.field("project", "id"))));
});

test("a literal must be what it is compared with: a date, a pattern", () => {
  expectDiagnostic(withRule(e.gt(e.field<string>("createdAt"), e.lit("yesterday"))), "EXPR_INVALID_LITERAL");
  expectDiagnostic(withRule(e.matches(e.field<string>("title"), "(")), "EXPR_INVALID_LITERAL");

  expectClean(withRule(e.gt(e.field<string>("createdAt"), e.lit("2026-01-01T00:00:00Z"))));
  expectClean(withRule(e.matches(e.field<string>("title"), "^[A-Z]")));
});

test("a bare value where an expression belongs is reported, not followed", () => {
  const bare = "open" as unknown as Expr<string>;
  const found = expectDiagnostic(withRule(e.eq(e.field<string>("status"), bare)), "EXPR_MALFORMED", "entities.Task.invariants[0]");
  assert.match(found.hint ?? "", /e\.lit/);
});

test("a JSON field takes any value and stands in for none", () => {
  const withMeta = (rule: Expr<boolean>): AppSpec =>
    withTask({ fields: { ...taskFields, meta: f.json() }, invariants: [{ code: "RULE", rule, message: "x" }] });

  expectDiagnostic(withMeta(e.field<boolean>("meta")), "EXPR_TYPE_MISMATCH");
  expectClean(withMeta(e.isNotNull(e.field("meta"))));
  // What is inside it is not known, so a path into it is not judged.
  expectClean(withMeta(e.eq(e.field("meta", "kind"), e.lit("x"))));
});

test("what is assigned to a field must be of the field's kind", () => {
  const saving = (values: Record<string, Expr<unknown>>): AppSpec =>
    withApp({ operations: { tasks: { ...base.operations.tasks, beforeSave: [{ kind: "setFields", target: "self", values }] } } });

  const found = expectDiagnostic(saving({ estimate: e.lit("many") }), "EXPR_TYPE_MISMATCH", "operations.tasks.beforeSave[0]");
  assert.match(found.message, /"estimate"/);
  expectDiagnostic(saving({ title: e.field("estimate") }), "EXPR_TYPE_MISMATCH");

  expectClean(saving({ title: e.trim(e.field<string>("title")), estimate: e.lit(3) }));
});

// ---------------------------------------------------------------------------
// Numbers and strings a specification is tuned with
// ---------------------------------------------------------------------------

test("sizes and counts must be whole numbers that make sense", () => {
  expectDiagnostic(withField("code", f.string({ maxLength: -1 })), "INVALID_NUMBER", "entities.Task.fields.code.type.maxLength");
  expectDiagnostic(withField("code", f.string({ maxLength: 0 })), "INVALID_NUMBER");
  expectDiagnostic(withField("code", f.string({ maxLength: 2.5 })), "INVALID_NUMBER");
  expectDiagnostic(withField("code", f.string({ minLength: -1, maxLength: 10 })), "INVALID_NUMBER");

  const auth = (accessTokenMinutes: number): AppSpec =>
    withApp({ security: { ...base.security, authSchemes: [{ kind: "bearerJwt", accessTokenMinutes }] } });
  expectDiagnostic(auth(0), "INVALID_NUMBER", "security.authSchemes[0].accessTokenMinutes");
  expectClean(auth(15));

  // A limit may be negative where the value itself may be: a temperature, a balance.
  expectClean(withField("offset", f.int({ min: -10, max: 10 })));
});

test("a page cannot be larger than the largest page", () => {
  const paged = (defaultPageSize: number, maxPageSize: number): AppSpec =>
    withApp({
      operations: {
        ...base.operations,
        board: op.query({
          auth: { kind: "authenticated" },
          entity: "Task",
          outputDto: "TaskRow",
          cardinality: "paged",
          pagination: { style: "cursor", defaultPageSize, maxPageSize },
        }),
      },
    });

  expectDiagnostic(paged(100, 50), "INVALID_NUMBER", "operations.board.pagination.defaultPageSize");
  expectDiagnostic(paged(0, 50), "INVALID_NUMBER");
  expectClean(paged(25, 50));
});

test("a default must be a value its own field accepts", () => {
  expectDiagnostic(withField("rank", f.int({ min: 0, default: -1 })), "INVALID_DEFAULT", "entities.Task.fields.rank.default");
  expectDiagnostic(withField("rank", f.int({ max: 5, default: 6 })), "INVALID_DEFAULT");
  expectDiagnostic(withField("code", f.string({ maxLength: 3, default: "long" })), "INVALID_DEFAULT");
  expectDiagnostic(withField("code", f.string({ pattern: "^[a-z]+$", default: "A1" })), "INVALID_DEFAULT");
  expectDiagnostic(withField("price", f.money({ minMinor: 0, default: { amountMinor: -1, currency: "NOK" } })), "INVALID_DEFAULT");
  expectDiagnostic(
    withField("price", f.money({ allowedCurrencies: ["NOK"], default: { amountMinor: 1, currency: "EUR" } })),
    "INVALID_DEFAULT",
  );

  expectClean(withField("rank", f.int({ min: 0, max: 5, default: 5 })));
  expectClean(withField("price", f.money({ defaultCurrency: "NOK", minMinor: 0, default: { amountMinor: 0, currency: "NOK" } })));
});

test("a date is a day the calendar has", () => {
  expectDiagnostic(withField("day", f.date({ default: "2026-02-31" })), "INVALID_DEFAULT", "entities.Task.fields.day.default");
  expectDiagnostic(withField("day", f.date({ min: "2026-02-30" })), "TYPE_RANGE");
  expectDiagnostic(withField("day", f.date({ max: "2026-04-31" })), "TYPE_RANGE");
  expectDiagnostic(withField("day", f.datetime({ default: "2025-02-29T12:00:00Z" })), "INVALID_DEFAULT");
  const after = (day: string): AppSpec => withTask({ fields: { ...taskFields, day: f.date() }, invariants: [{ code: "RULE", rule: e.gt(e.field("day"), e.lit(day)), message: "x" }] });
  expectDiagnostic(after("2026-02-31"), "EXPR_INVALID_LITERAL");

  expectClean(withField("day", f.date({ min: "2024-02-29", default: "2028-02-29" })));
  expectClean(after("2026-02-28"));
});

test("a time of day has no fractions of a second, which nothing else takes either", () => {
  for (const at of ["12:30:15.5", "12:30:00.000", "24:00"]) {
    expectDiagnostic(withField("at", f.time({ default: at })), "INVALID_DEFAULT", "entities.Task.fields.at.default");
    expectDiagnostic(withTask({ fields: { ...taskFields, at: f.time() }, invariants: [{ code: "RULE", rule: e.gt(e.field("at"), e.lit(at)), message: "x" }] }), "EXPR_INVALID_LITERAL");
  }
  for (const at of ["09:30", "12:30:15"]) expectClean(withField("at", f.time({ default: at })));
});

test("a record is not known by what is never read back", () => {
  for (const hidden of [{ privacy: "secret" }, { writeOnly: true }] as const) {
    const pin = f.string({ ...hidden, required: true });
    expectDiagnostic(withTask({ fields: { ...taskFields, pin }, displayField: "pin" }), "HIDDEN_FIELD_AS_NAME", "entities.Task.displayField");
    expectDiagnostic(withTask({ fields: { ...taskFields, pin }, primaryKey: { kind: "natural", field: "pin" } }), "HIDDEN_FIELD_AS_NAME", "entities.Task.primaryKey");
  }
});

test("a list cannot be searched, filtered or sorted by what is never read back", () => {
  for (const hidden of [{ privacy: "secret" }, { writeOnly: true }] as const) {
    for (const use of ["searchable", "filterable", "sortable"] as const) {
      const found = expectDiagnostic(withField("pin", f.string({ ...hidden, [use]: true })), "HIDDEN_FIELD_IN_LIST", "entities.Task.fields.pin");
      assert.equal(found.severity, "error");
    }
    const pin = f.string(hidden);
    expectDiagnostic(withTask({ fields: { ...taskFields, pin }, fullText: [{ name: "words", fields: ["title", "pin"] }] }), "HIDDEN_FIELD_IN_LIST", "entities.Task.fullText[0].fields[1]");
    const sorted = withTask({ fields: { ...taskFields, pin } });
    const { tasks } = base.operations;
    expectDiagnostic({ ...sorted, operations: { tasks: { ...tasks, defaultSort: { field: "pin", direction: "asc" } } as typeof tasks } }, "HIDDEN_FIELD_IN_LIST", "operations.tasks.defaultSort");
    const query = (more: object): AppSpec => ({ ...sorted, operations: { ...base.operations, board: op.query({ auth: { kind: "authenticated" }, entity: "Task", outputDto: "TaskRow", cardinality: "list", ...more }) } });
    expectDiagnostic(query({ filterableFields: ["pin"] }), "HIDDEN_FIELD_IN_LIST", "operations.board.filterableFields");
    expectDiagnostic(query({ sortableFields: ["pin"] }), "HIDDEN_FIELD_IN_LIST", "operations.board.sortableFields");
  }
  // A generator that is handed one all the same finds nothing to ask by.
  const spec = withField("pin", f.string({ privacy: "secret", searchable: true, filterable: true, sortable: true }));
  const listing = resolveModel(spec).actions.find((action) => action.id === "tasks.list")?.listing;
  assert.deepEqual([listing?.filterable.includes("pin"), listing?.sortable.includes("pin")], [false, false]);
});

test("the field that holds a state is moved by the transitions alone", () => {
  // At level 1 the field may be written without readOnly and without a default.
  const open = withTask({ fields: { ...taskFields, status: f.enum("TaskStatus", { required: true }) } });
  expectClean(open);
  const { dtos, entities } = resolveModel(open);
  assert.deepEqual(dtos["TaskWrite"]?.fields.map((field) => field.name).includes("status"), false);
  assert.equal(entities["Task"]?.fields.find((field) => field.name === "status")?.def.default, "open");
  const picked: AppSpec = { ...open, dtos: { ...open.dtos, TaskWrite: dto.fromEntity({ sourceEntity: "Task", direction: "write", pick: ["title", "status", "projectId"], requireVersion: true }) } };
  assert.match(expectDiagnostic(picked, "READONLY_IN_WRITE_DTO", "dtos.TaskWrite.pick").message, /holds the state/);
});

test("patterns, currencies, time zones, language tags and media types must be real", () => {
  expectDiagnostic(withField("code", f.string({ pattern: "(" })), "INVALID_PATTERN", "entities.Task.fields.code.type.pattern");

  expectDiagnostic(withField("price", f.money({ defaultCurrency: "kr" })), "INVALID_CURRENCY");
  expectDiagnostic(withField("price", f.money({ defaultCurrency: "EUR", allowedCurrencies: ["NOK", "SEK"] })), "INVALID_CURRENCY");
  const unknown = expectDiagnostic(withField("price", f.money({ defaultCurrency: "NKO" })), "UNKNOWN_CURRENCY");
  assert.equal(unknown.severity, "warning");

  expectDiagnostic(withApp({ i18n: { ...base.i18n, defaultTimezone: "Europe/Olso" } }), "INVALID_TIMEZONE", "i18n.defaultTimezone");
  expectClean(withApp({ i18n: { ...base.i18n, defaultTimezone: "Europe/Oslo" } }));

  expectDiagnostic(withApp({ i18n: { defaultLocale: "en", supportedLocales: ["en", "norsk"] } }), "INVALID_LOCALE", "supportedLocales[1]");
  expectDiagnostic(withApp({ i18n: { defaultLocale: "en", supportedLocales: ["en"], fallbackLocale: "nb" } }), "UNKNOWN_LOCALE");
  expectClean(withApp({ i18n: { defaultLocale: "en", supportedLocales: ["en", "nb-NO"], fallbackLocale: "nb-NO" } }));

  expectDiagnostic(withField("scan", f.file({ acceptMimeTypes: ["pdf"] })), "INVALID_MIME_TYPE");
  expectClean(withField("scan", f.file({ acceptMimeTypes: ["application/pdf", "image/*"] })));
});

// ---------------------------------------------------------------------------
// A field must be of a kind that can do what it is used for
// ---------------------------------------------------------------------------

test("a field's kind must fit its use", () => {
  const searched = expectDiagnostic(withTask({ fullText: [{ name: "search", fields: ["estimate"] }] }), "FIELD_KIND_UNSUPPORTED", "entities.Task.fullText[0]");
  assert.match(searched.message, /an int field and cannot be searched as text/);

  const withMeta = (overrides: Parameters<typeof taskWith>[0]): AppSpec => withTask({ fields: { ...taskFields, meta: f.json() }, ...overrides });
  expectDiagnostic(withMeta({ indexes: [{ fields: ["meta"] }] }), "FIELD_KIND_UNSUPPORTED", "entities.Task.indexes[0]");
  expectDiagnostic(withMeta({ displayField: "meta" }), "FIELD_KIND_UNSUPPORTED", "entities.Task.displayField");

  expectClean(withTask({ fullText: [{ name: "search", fields: ["title"] }], indexes: [{ fields: ["estimate"] }], displayField: "title" }));
});

test("a primary key is made of required fields that can identify a row", () => {
  const keyed = (code: FieldDef): AppSpec =>
    withApp({
      entities: {
        ...base.entities,
        Label: defineEntity({ label: "Label", primaryKey: { kind: "natural", field: "code" }, fields: { code } }),
      },
    });

  expectDiagnostic(keyed(f.string({ maxLength: 20 })), "PRIMARY_KEY_OPTIONAL", "entities.Label.fields.code");
  expectDiagnostic(keyed(f.bool({ required: true })), "FIELD_KIND_UNSUPPORTED", "entities.Label.primaryKey");
  expectClean(keyed(f.string({ maxLength: 20, required: true })));
});

test("the field that holds a state must be an enum", () => {
  const found = expectDiagnostic(withTask({ fields: { ...taskFields, status: f.string({ required: true }) } }), "STATE_FIELD_NOT_AN_ENUM");
  assert.equal(found.path, "entities.Task.fields.status");
});

test("a list can only be sorted and filtered by fields with an order", () => {
  const board = (overrides: Partial<Parameters<typeof op.query>[0]>): AppSpec => ({
    ...withTask({ fields: { ...taskFields, meta: f.json() } }),
    operations: {
      ...base.operations,
      board: op.query({ auth: { kind: "authenticated" }, entity: "Task", outputDto: "TaskRow", cardinality: "list", ...overrides }),
    },
  });

  expectDiagnostic(board({ sortableFields: ["meta"] }), "FIELD_KIND_UNSUPPORTED", "operations.board.sortableFields");
  expectDiagnostic(board({ filterableFields: ["meta"] }), "FIELD_KIND_UNSUPPORTED", "operations.board.filterableFields");
  expectDiagnostic(board({ defaultSort: { field: "meta", direction: "asc" } }), "FIELD_KIND_UNSUPPORTED");
  expectClean(board({ sortableFields: ["title"], filterableFields: ["status"], defaultSort: { field: "createdAt", direction: "desc" } }));
});

// ---------------------------------------------------------------------------
// References that were never followed
// ---------------------------------------------------------------------------

const Tag = defineEntity({ label: "Tag", fields: { name: f.string({ maxLength: 40, required: true }) } });

const tagged = (join: Parameters<typeof defineEntity>[0]["fields"], relation: Record<string, unknown> = {}): AppSpec =>
  withApp({
    entities: {
      Project,
      Tag,
      TaskTag: defineEntity({ label: "Task tag", fields: join }),
      Task: taskWith({
        relations: { ...taskRelations, tags: { kind: "manyToMany", target: "Tag", through: "TaskTag", foreignKey: "taskId", ...relation } },
      }),
    },
  });

test("a many-to-many relation names both ends of its join entity", () => {
  expectClean(tagged({ taskId: f.ref("Task", { required: true }), tagId: f.ref("Tag", { required: true }) }));

  // The key back to this entity.
  expectDiagnostic(tagged({ tagId: f.ref("Tag", { required: true }) }), "UNKNOWN_FOREIGN_KEY", "entities.Task.relations.tags.foreignKey");
  expectDiagnostic(
    tagged({ taskId: f.ref("Project", { required: true }), tagId: f.ref("Tag", { required: true }) }),
    "FOREIGN_KEY_NOT_A_REFERENCE",
    "entities.Task.relations.tags.foreignKey",
  );

  // The key on to the target: found when there is exactly one, named otherwise.
  expectDiagnostic(tagged({ taskId: f.ref("Task", { required: true }) }), "MANY_TO_MANY_TARGET_KEY");
  const two = { taskId: f.ref("Task", { required: true }), tagId: f.ref("Tag", { required: true }), parentTagId: f.ref("Tag") };
  const ambiguous = expectDiagnostic(tagged(two), "MANY_TO_MANY_TARGET_KEY");
  assert.match(ambiguous.message, /tagId, parentTagId/);
  expectClean(tagged(two, { targetKey: "tagId" }));
  expectDiagnostic(tagged(two, { targetKey: "tag" }), "UNKNOWN_FOREIGN_KEY", "relations.tags.targetKey");
  expectDiagnostic(tagged(two, { targetKey: "taskId" }), "FOREIGN_KEY_NOT_A_REFERENCE", "relations.tags.targetKey");
});

test("a join entity belongs to a many-to-many relation only", () => {
  expectDiagnostic(
    withApp({
      entities: {
        Task,
        Project: defineEntity({
          label: "Project",
          fields: { name: f.string({ maxLength: 80, required: true }) },
          relations: { tasks: { kind: "hasMany", target: "Task", foreignKey: "projectId", through: "Task" } },
        }),
      },
    }),
    "RELATION_CONFLICT",
    "entities.Project.relations.tasks",
  );
});

test("a command invalidates only what is cached", () => {
  const closing = (invalidates: readonly string[]): AppSpec =>
    withApp({
      operations: {
        ...base.operations,
        board: op.query({ auth: { kind: "authenticated" }, entity: "Task", outputDto: "TaskRow", cardinality: "list", cacheTags: ["boards"] }),
        closeAll: op.command({ auth: { kind: "authenticated" }, steps: [], invalidates }),
      },
    });

  const found = expectDiagnostic(closing(["bords"]), "UNKNOWN_CACHE_TAG", "operations.closeAll.invalidates[0]");
  assert.match(found.hint ?? "", /"boards"/);
  // A tag a query is cached under, or an operation by its own name.
  expectClean(closing(["boards", "tasks"]));
});

test("the id of a webhook event is found in what the webhook receives, or in a header", () => {
  const hook = (eventIdPath: string): AppSpec =>
    withApp({
      dtos: { ...base.dtos, Ping: dto.define({ direction: "write", fields: { eventId: f.string({ required: true }) } }) },
      operations: {
        ...base.operations,
        ping: op.webhook({
          provider: "pinger",
          verification: { kind: "hmacSha256", header: "X-Signature", secretEnv: "PING_SECRET" },
          eventIdPath,
          inputDto: "Ping",
          steps: [],
        }),
      },
    });

  const found = expectDiagnostic(hook("eventID"), "UNKNOWN_FIELD", "operations.ping.eventIdPath");
  assert.match(found.hint ?? "", /eventId/);
  expectClean(hook("eventId"));
  expectClean(hook("header:X-Event-Id"));
});

test("what an external port takes and gives is checked like any other fields", () => {
  const port = (to: FieldDef): AppSpec =>
    withApp({
      async: {
        externalPorts: {
          mail: { kind: "externalPort", category: "email", description: "Mail", operations: { send: { input: { to }, output: {} } } },
        },
      },
    });

  expectDiagnostic(port(f.ref("Usr")), "UNKNOWN_ENTITY", "async.externalPorts.mail.operations.send.input.to");
  expectDiagnostic(port(f.string({ maxLength: 0 })), "INVALID_NUMBER", "async.externalPorts.mail.operations.send.input.to");
  expectClean(port(f.string({ maxLength: 254 })));
});

test("a parameter no filter reads does not narrow a query", () => {
  const board = (defaultWhere?: Expr<boolean>): AppSpec =>
    withApp({
      operations: {
        ...base.operations,
        board: op.query({
          auth: { kind: "authenticated" },
          entity: "Task",
          params: { projectId: f.ref("Project", { required: true }) },
          outputDto: "TaskRow",
          cardinality: "list",
          ...(defaultWhere !== undefined ? { defaultWhere } : {}),
        }),
      },
    });

  const found = expectDiagnostic(board(), "QUERY_PARAM_UNUSED", "operations.board.params.projectId");
  assert.equal(found.severity, "warning");
  expectClean(board(e.eq(e.field("projectId"), e.param("projectId"))));

  // A placeholder in the address is a parameter too.
  const byAddress = withApp({
    operations: {
      ...base.operations,
      board: op.query({
        auth: { kind: "authenticated" },
        entity: "Task",
        outputDto: "TaskRow",
        cardinality: "list",
        transport: { http: { method: "GET", path: "/api/projects/{projectId}/board" } },
      }),
    },
  });
  expectDiagnostic(byAddress, "QUERY_PARAM_UNUSED", "operations.board.transport");
});

test("nothing new is reported for the base fixture", () => {
  assert.deepEqual(diagnose(base), []);
});
