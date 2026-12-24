import assert from "node:assert/strict";
import test from "node:test";
import { asyncDsl, defineEntity, defineEnum, defineStateMachine, dto, e, f, op, view, type AppSpec, type StateMachineDef } from "../examples/toolkit/index.ts";
import { base, expectClean, expectDiagnostic, Project, Task, taskFields, TaskFlow, taskWith, withApp } from "./helpers.ts";

const withTask = (overrides: Parameters<typeof taskWith>[0]): AppSpec =>
  withApp({ entities: { Project, Task: taskWith(overrides) } });

test("the base fixture is valid without warnings", () => {
  expectClean(base);
});

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

test("a misspelled field in an invariant is reported with a suggestion", () => {
  const found = expectDiagnostic(
    withTask({ invariants: [{ code: "POSITIVE", rule: e.gte(e.field<number>("estimat"), e.lit(0)), message: "x" }] }),
    "EXPR_UNKNOWN_REFERENCE",
    "entities.Task.invariants[0]",
  );
  assert.match(found.hint ?? "", /estimate/);
});

test("expressions may follow a single-valued relation but not a collection", () => {
  expectClean(withTask({ invariants: [{ code: "NAMED", rule: e.isNotNull(e.field("project", "name")), message: "x" }] }));

  expectDiagnostic(
    withTask({ invariants: [{ code: "NAMED", rule: e.isNotNull(e.field("project", "nam")), message: "x" }] }),
    "EXPR_UNKNOWN_REFERENCE",
  );

  const collection = expectDiagnostic(
    withApp({
      entities: {
        Task,
        Project: defineEntity({
          label: "Project",
          fields: { name: f.string({ maxLength: 80, required: true }) },
          relations: { tasks: { kind: "hasMany", target: "Task", foreignKey: "projectId" } },
          invariants: [{ code: "BAD", rule: e.isNotNull(e.field("tasks", "title")), message: "x" }],
        }),
      },
    }),
    "EXPR_UNKNOWN_REFERENCE",
  );
  assert.match(collection.message, /collection/);
});

test("aggregates need a collection relation and check their own scope", () => {
  expectDiagnostic(
    withTask({ invariants: [{ code: "X", rule: e.gt(e.count("project"), e.lit(0)), message: "x" }] }),
    "EXPR_AGGREGATE_NOT_COLLECTION",
  );

  const project = (where: Parameters<typeof e.count>[1]) =>
    withApp({
      entities: {
        Task,
        Project: defineEntity({
          label: "Project",
          fields: { name: f.string({ maxLength: 80, required: true }) },
          relations: { tasks: { kind: "hasMany", target: "Task", foreignKey: "projectId" } },
          invariants: [{ code: "HAS_OPEN", rule: e.gte(e.count("tasks", where), e.lit(0)), message: "x" }],
        }),
      },
    });
  // The filter is evaluated against each Task, not against the Project.
  expectClean(project(e.eq(e.field("status"), e.lit("open"))));
  expectDiagnostic(project(e.eq(e.field("name"), e.lit("x"))), "EXPR_UNKNOWN_REFERENCE");
});

test("role and permission checks inside expressions must name declared ones", () => {
  const policy = (rule: ReturnType<typeof e.hasRole> | ReturnType<typeof e.hasPermission>): AppSpec =>
    withApp({ security: { ...base.security, rowPolicies: [{ entity: "Task", operations: ["read"], rule }] } });
  expectDiagnostic(policy(e.hasRole("ghost")), "UNKNOWN_ROLE");
  expectDiagnostic(policy(e.hasPermission("task.destroy")), "UNKNOWN_PERMISSION");
  expectClean(policy(e.hasRole("member")));
});

// ---------------------------------------------------------------------------
// Entities and state machines
// ---------------------------------------------------------------------------

test("a field may not redeclare what a trait already provides", () => {
  expectDiagnostic(withTask({ fields: { ...taskFields, createdAt: f.datetime() } }), "FIELD_SHADOWS_TRAIT");
});

test("defaults must fit their type", () => {
  expectDiagnostic(withTask({ fields: { ...taskFields, estimate: f.int({ default: "many" }) } }), "INVALID_DEFAULT");
  expectDiagnostic(
    withTask({ fields: { ...taskFields, status: f.enum("TaskStatus", { required: true, default: "archived", readOnly: true }) } }),
    "INVALID_DEFAULT",
  );
});

test("a relation's foreign key must be a reference to the related entity", () => {
  expectDiagnostic(
    withTask({ fields: { ...taskFields, projectId: f.string({ required: true }) } }),
    "FOREIGN_KEY_NOT_A_REFERENCE",
  );
});

test("setNull needs a field that can actually be null", () => {
  expectDiagnostic(
    withTask({ fields: { ...taskFields, projectId: f.ref("Project", { required: true, onDelete: "setNull" }) } }),
    "SET_NULL_ON_REQUIRED_REF",
  );
});

test("state machine states and the state field's enum must agree", () => {
  const machine = defineStateMachine({
    entity: "Task",
    initial: "open",
    states: [
      { name: "open", label: "Open" },
      { name: "blocked", label: "Blocked" },
      { name: "done", label: "Done", terminal: true },
    ],
    transitions: [
      { action: "block", label: "Block", from: "open", to: "blocked" },
      { action: "complete", label: "Complete", from: ["open", "blocked"], to: "done" },
    ],
  });
  expectDiagnostic(withApp({ stateMachines: { TaskFlow: machine } }), "STATE_NOT_IN_ENUM");

  expectDiagnostic(
    withApp({
      enums: {
        TaskStatus: defineEnum([
          { value: "open", label: "Open" },
          { value: "done", label: "Done" },
          { value: "stale", label: "Stale" },
        ]),
      },
    }),
    "ENUM_VALUE_NOT_A_STATE",
  );
});

test("state machine structure problems are reported", () => {
  const machine = (transitions: StateMachineDef["transitions"]) =>
    withApp({ stateMachines: { TaskFlow: { ...TaskFlow, transitions } } });

  expectDiagnostic(
    machine([
      { action: "complete", label: "Complete", from: "open", to: "done" },
      { action: "reopen", label: "Reopen", from: "done", to: "open" },
    ]),
    "TRANSITION_FROM_TERMINAL",
  );
  expectDiagnostic(
    machine([
      { action: "complete", label: "Complete", from: "open", to: "done" },
      { action: "complete", label: "Again", from: "open", to: "done" },
    ]),
    "DUPLICATE_TRANSITION",
  );
  expectDiagnostic(
    withApp({
      stateMachines: {
        TaskFlow: { ...TaskFlow, states: [{ name: "open", label: "Open", lockFields: ["titel"] }, TaskFlow.states[1]!] },
      },
    }),
    "UNKNOWN_FIELD",
    "lockFields",
  );
});

// ---------------------------------------------------------------------------
// Effect pipelines
// ---------------------------------------------------------------------------

const asyncParts = {
  events: {
    "task.completed": asyncDsl.event({ version: 1, payload: { taskId: f.ref("Task", { required: true }), title: f.string() } }),
  },
  jobs: {
    notifyOwner: asyncDsl.job({
      payload: { taskId: f.ref("Task", { required: true }) },
      retry: { maxAttempts: 3, initialDelaySeconds: 5, backoff: "exponential" },
      steps: [],
    }),
  },
} as const;

const withEffects = (effects: NonNullable<StateMachineDef["transitions"][number]["effects"]>): AppSpec =>
  withApp({
    async: asyncParts,
    stateMachines: {
      TaskFlow: { ...TaskFlow, transitions: [{ ...TaskFlow.transitions[0]!, effects }] },
    },
  });

test("effect payloads are checked against the event or job they feed", () => {
  expectClean(withEffects([{ kind: "emitEvent", event: "task.completed", payload: { taskId: e.field("id"), title: e.field("title") } }]));

  expectDiagnostic(withEffects([{ kind: "emitEvent", event: "task.completed", payload: { title: e.field("title") } }]), "MISSING_REQUIRED_VALUE");
  expectDiagnostic(
    withEffects([{ kind: "emitEvent", event: "task.completed", payload: { taskId: e.field("id"), titel: e.field("title") } }]),
    "UNKNOWN_FIELD",
    "payload.titel",
  );
  expectDiagnostic(withEffects([{ kind: "enqueueJob", job: "notifyOwner", payload: {} }]), "MISSING_REQUIRED_VALUE");
});

test("steps bind names that later steps can read, and nothing else", () => {
  expectClean(
    withEffects([
      { kind: "load", as: "parent", entity: "Project", by: { id: e.field("projectId") } },
      { kind: "audit", action: "completed", summary: e.field("parent", "name") },
    ]),
  );
  expectDiagnostic(
    withEffects([
      { kind: "load", as: "parent", entity: "Project", by: { id: e.field("projectId") } },
      { kind: "audit", action: "completed", summary: e.field("parent", "title") },
    ]),
    "EXPR_UNKNOWN_REFERENCE",
  );
  expectDiagnostic(withEffects([{ kind: "setFields", target: "parent", values: { name: e.lit("x") } }]), "UNKNOWN_STEP_TARGET");
  // A transition without an input DTO has no input to read.
  expectDiagnostic(withEffects([{ kind: "audit", action: "completed", summary: e.input("note") }]), "EXPR_SCOPE_UNAVAILABLE");
});

test("creating a record must supply its required fields and only known ones", () => {
  expectDiagnostic(
    withEffects([{ kind: "createEntity", entity: "Task", values: { title: e.lit("Follow-up") } }]),
    "MISSING_REQUIRED_VALUE",
  );
  expectDiagnostic(
    withEffects([{ kind: "createEntity", entity: "Project", values: { name: e.lit("Next"), colour: e.lit("red") } }]),
    "UNKNOWN_FIELD",
  );
  expectDiagnostic(withEffects([{ kind: "setFields", target: "self", values: { createdAt: e.ctx.now } }]), "IMMUTABLE_FIELD_ASSIGNED");
  const keyed = withEffects([{ kind: "setFields", target: "self", values: { title: e.lit("new") } }]);
  expectDiagnostic({ ...keyed, entities: { ...keyed.entities, Task: { ...keyed.entities["Task"]!, primaryKey: { kind: "natural", field: "title" } } } }, "IMMUTABLE_FIELD_ASSIGNED");
});

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

test("DTO projections that cannot be honoured are rejected", () => {
  const withDto = (name: string, def: ReturnType<typeof dto.fromEntity>): AppSpec => withApp({ dtos: { ...base.dtos, [name]: def } });

  expectDiagnostic(withDto("TaskWrite", dto.fromEntity({ sourceEntity: "Task", direction: "write", pick: ["title", "status", "projectId"] })), "READONLY_IN_WRITE_DTO");
  expectDiagnostic(withDto("ProjectRead", dto.fromEntity({ sourceEntity: "Project", direction: "read", includeMeta: ["id", "version"] })), "DTO_META_UNAVAILABLE");
  expectDiagnostic(withDto("ProjectWrite", dto.fromEntity({ sourceEntity: "Project", direction: "write", requireVersion: true })), "VERSION_WITHOUT_VERSIONED");
  expectDiagnostic(
    withDto("TaskRow", dto.fromEntity({ sourceEntity: "Task", direction: "read", pick: ["title", "status"], includeMeta: ["id"], rename: { status: "title" } })),
    "DTO_DUPLICATE_FIELD",
  );
  expectDiagnostic(
    withDto("TaskDetail", dto.fromEntity({ sourceEntity: "Task", direction: "read", includeMeta: true, include: { project: { dto: "TaskRow" } } })),
    "INCLUDE_DTO_ENTITY_MISMATCH",
  );
});

test("include cycles between DTOs are detected", () => {
  const found = expectDiagnostic(
    withApp({
      dtos: {
        ...base.dtos,
        ProjectRead: dto.fromEntity({ sourceEntity: "Project", direction: "read", includeMeta: ["id"], include: { tasks: { dto: "TaskDetail" } } }),
      },
    }),
    "DTO_INCLUDE_CYCLE",
  );
  assert.match(found.message, /TaskDetail -> ProjectRead -> TaskDetail|ProjectRead -> TaskDetail -> ProjectRead/);
});

// ---------------------------------------------------------------------------
// Operations and security
// ---------------------------------------------------------------------------

test("resource features must be backed by the entity", () => {
  const resource = (overrides: Partial<Parameters<typeof op.resource>[0]>, entity = "Project"): AppSpec =>
    withApp({
      operations: {
        ...base.operations,
        projects: op.resource({
          entity,
          readPermission: "task.read",
          writePermission: "task.write",
          listDto: "ProjectRead",
          detailDto: "ProjectRead",
          ...overrides,
        }),
      },
    });

  expectClean(resource({}));
  expectDiagnostic(resource({ enableArchive: true }), "RESOURCE_FEATURE_UNSUPPORTED");
  expectDiagnostic(resource({ enableHistory: true }), "RESOURCE_FEATURE_UNSUPPORTED");
  expectDiagnostic(resource({ enableTransitions: true }), "RESOURCE_FEATURE_UNSUPPORTED");
  expectDiagnostic(resource({ enableCreate: true }), "RESOURCE_MISSING_DTO");
  expectDiagnostic(resource({ createDto: "ProjectRead" }), "DTO_DIRECTION_MISMATCH");
  expectDiagnostic(resource({ listDto: "TaskRow" }), "RESOURCE_DTO_ENTITY_MISMATCH");
});

test("two actions resolving to the same request are a collision", () => {
  const found = expectDiagnostic(
    withApp({
      operations: {
        ...base.operations,
        archiveTask: op.command({
          auth: { kind: "authenticated" },
          transport: { http: { method: "POST", path: "/api/tasks/{taskId}/archive" } },
          steps: [],
        }),
      },
    }),
    "HTTP_ROUTE_COLLISION",
  );
  assert.match(found.message, /tasks\.archive/);
});

test("grants may only use scopes the permission supports", () => {
  expectDiagnostic(
    withApp({
      security: { ...base.security, roles: { member: { label: "Member", grants: { "task.write": "team" } } } },
    }),
    "GRANT_SCOPE_NOT_ALLOWED",
  );
});

test("stream topics and scheduled jobs are checked", () => {
  expectDiagnostic(
    withApp({
      operations: {
        ...base.operations,
        feed: op.stream({ auth: { kind: "authenticated" }, topics: ["Task", "Tsak"], outputDto: "TaskRow" }),
      },
    }),
    "UNKNOWN_TOPIC",
  );
  expectDiagnostic(
    withApp({
      async: { ...asyncParts, schedules: { nightly: asyncDsl.schedule({ cron: "0 3 * * *", scope: "global", job: "notifyOwner" }) } },
    }),
    "SCHEDULE_JOB_REQUIRES_PAYLOAD",
  );
});

// ---------------------------------------------------------------------------
// UI bindings
// ---------------------------------------------------------------------------

const withView = (name: keyof typeof base.ui.views, def: AppSpec["ui"]["views"][string]): AppSpec =>
  withApp({ ui: { ...base.ui, views: { ...base.ui.views, [name]: def } } });

test("views may only bind fields their source DTO carries", () => {
  const found = expectDiagnostic(
    withView("taskList", view.list({ title: "Tasks", source: "tasks", columns: [{ field: "estimate" }] })),
    "UNKNOWN_VIEW_FIELD",
  );
  assert.match(found.message, /TaskRow/);

  expectDiagnostic(
    withView("taskDetail", view.detail({ title: "Task", source: "tasks", titleField: "headline", sections: [] })),
    "UNKNOWN_VIEW_FIELD",
    "titleField",
  );
  expectDiagnostic(
    withView(
      "taskList",
      view.list({
        title: "Tasks",
        source: "tasks",
        columns: [{ field: "title" }],
        rowActions: [
          { id: "open", label: "Open", visibleWhen: e.eq(e.field("estimate"), e.lit(1)), target: { kind: "navigate", route: "tasks" } },
        ],
      }),
    ),
    "EXPR_UNKNOWN_REFERENCE",
    "rowActions[0].visibleWhen",
  );
});

test("list affordances must be supported by the source", () => {
  const list = (overrides: Partial<Parameters<typeof view.list>[0]>): AppSpec =>
    withView("taskList", view.list({ title: "Tasks", source: "tasks", columns: [{ field: "title" }], ...overrides }));

  expectDiagnostic(list({ columns: [{ field: "status", sortable: true }] }), "COLUMN_NOT_SORTABLE");
  expectDiagnostic(list({ filters: [{ field: "title" }] }), "FILTER_NOT_FILTERABLE");
  expectDiagnostic(list({ filters: [{ field: "colour" }] }), "UNKNOWN_FIELD");
  expectDiagnostic(list({ columns: [{ field: "title", linkToRoute: "nowhere" }] }), "UNKNOWN_ROUTE");
  expectClean(list({ filters: [{ field: "status" }], searchable: true }));
});

test("navigation must satisfy the target route's parameters", () => {
  const click = (target: Parameters<typeof view.list>[0]["onRowClick"]): AppSpec =>
    withView("taskList", view.list({ title: "Tasks", source: "tasks", columns: [{ field: "title" }], ...(target ? { onRowClick: target } : {}) }));

  expectDiagnostic(click({ kind: "navigate", route: "taskDetail" }), "ROUTE_PARAM_MISSING");
  expectDiagnostic(click({ kind: "navigate", route: "taskDetail", params: { id: e.field("id"), tab: e.lit("x") } }), "UNKNOWN_ROUTE_PARAM");
});

test("route parameters and paths must line up", () => {
  const routes = (taskDetail: AppSpec["ui"]["routes"][string]): AppSpec =>
    withApp({ ui: { ...base.ui, routes: { ...base.ui.routes, taskDetail } } });

  expectDiagnostic(routes({ path: "/tasks/:id", view: "taskDetail", params: { id: f.string({ required: true }), tab: f.string() } }), "ROUTE_PARAM_NOT_IN_PATH");
  expectDiagnostic(routes({ path: "/tasks/:id", view: "taskDetail" }), "ROUTE_PARAM_UNDECLARED");
  expectDiagnostic(routes({ path: "/tasks/new", view: "taskDetail" }), "DUPLICATE_ROUTE_PATH");
});

test("forms must be able to submit what their operation requires", () => {
  const form = (overrides: Partial<Parameters<typeof view.form>[0]>): AppSpec =>
    withView(
      "taskForm",
      view.form({ title: "Task", submitOperation: "tasks", mode: "create", sections: [{ fields: [{ field: "title" }, { field: "projectId" }] }], ...overrides }),
    );

  expectClean(form({}));
  expectDiagnostic(form({ sections: [{ fields: [{ field: "title" }] }] }), "FORM_MISSING_REQUIRED_FIELD");
  expectDiagnostic(form({ sections: [{ fields: [{ field: "title" }, { field: "projectId" }, { field: "status" }] }] }), "UNKNOWN_VIEW_FIELD");

  const readOnlyResource = withApp({
    operations: {
      tasks: op.resource({ entity: "Task", readPermission: "task.read", writePermission: "task.write", listDto: "TaskRow", detailDto: "TaskDetail", enableHistory: true }),
    },
  });
  expectDiagnostic(readOnlyResource, "FORM_OPERATION_UNSUPPORTED");
});

test("detail sections need the feature they display", () => {
  const detail = (sections: Parameters<typeof view.detail>[0]["sections"]): AppSpec =>
    withView("taskDetail", view.detail({ title: "Task", source: "tasks", titleField: "title", sections }));

  expectDiagnostic(detail([{ id: "c", title: "Comments", kind: "comments" }]), "SECTION_FEATURE_UNAVAILABLE");
  expectDiagnostic(detail([{ id: "r", title: "Related", kind: "relatedList", source: "subtasks" }]), "UNKNOWN_SECTION_SOURCE");
  expectDiagnostic(detail([{ id: "r", title: "Project", kind: "relatedList", source: "project" }]), "INVALID_VIEW_SOURCE");
});

test("views nobody can reach are flagged", () => {
  expectDiagnostic(
    withApp({ ui: { ...base.ui, views: { ...base.ui.views, orphan: view.dashboard({ title: "Orphan", widgets: [] }) } } }),
    "UNUSED_VIEW",
  );
});
