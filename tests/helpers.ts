import assert from "node:assert/strict";
import {
  compileToIR,
  defineApp,
  defineEntity,
  defineEnum,
  defineStateMachine,
  dto,
  e,
  f,
  formatDiagnostics,
  op,
  validateApp,
  view,
  type AppIR,
  type AppSpec,
  type Diagnostic,
  type EntityDef,
} from "../examples/toolkit/index.ts";

/**
 * A small, fully valid task-tracking specification. Tests derive broken or
 * extended variants from it with `withApp`, so each test states only the part
 * it is about.
 */

export const Project = defineEntity({
  label: "Project",
  fields: {
    name: f.string({ maxLength: 80, required: true }),
  },
  relations: {
    tasks: { kind: "hasMany", target: "Task", foreignKey: "projectId" },
  },
});

export const taskFields = {
  title: f.string({ maxLength: 80, required: true, sortable: true, searchable: true }),
  status: f.enum("TaskStatus", { required: true, default: "open", readOnly: true, filterable: true }),
  estimate: f.int({ min: 0 }),
  projectId: f.ref("Project", { required: true }),
};

export const taskRelations = {
  project: { kind: "belongsTo", target: "Project", foreignKey: "projectId" },
} as const;

export const Task = defineEntity({
  label: "Task",
  pluralLabel: "Tasks",
  traits: ["timestamps", "versioned", "archivable", "auditable"],
  stateMachine: "TaskFlow",
  fields: taskFields,
  relations: taskRelations,
});

export const TaskFlow = defineStateMachine({
  entity: "Task",
  initial: "open",
  states: [
    { name: "open", label: "Open" },
    { name: "done", label: "Done", terminal: true },
  ],
  transitions: [{ action: "complete", label: "Complete", from: "open", to: "done", permission: "task.write" }],
});

export const base = defineApp({
  app: { id: "tasks", name: "Tasks", version: "1.0.0" },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  enums: {
    TaskStatus: defineEnum([
      { value: "open", label: "Open" },
      { value: "done", label: "Done" },
    ]),
  },
  entities: { Project, Task },
  stateMachines: { TaskFlow },
  dtos: {
    TaskRow: dto.fromEntity({
      sourceEntity: "Task",
      direction: "read",
      pick: ["title", "status", "projectId"],
      includeMeta: ["id", "version"],
    }),
    TaskDetail: dto.fromEntity({
      sourceEntity: "Task",
      direction: "read",
      includeMeta: true,
      include: { project: { dto: "ProjectRead" } },
    }),
    TaskWrite: dto.fromEntity({ sourceEntity: "Task", direction: "write", requireVersion: true }),
    ProjectRead: dto.fromEntity({ sourceEntity: "Project", direction: "read", includeMeta: ["id"] }),
  },
  security: {
    tenancy: { mode: "single" },
    authSchemes: [{ kind: "bearerJwt", accessTokenMinutes: 15 }],
    permissions: {
      "task.read": { description: "Read tasks" },
      "task.write": { description: "Write tasks", scopes: ["own", "all"] },
    },
    roles: {
      member: { label: "Member", grants: { "task.read": true, "task.write": "all" } },
    },
  },
  operations: {
    tasks: op.resource({
      entity: "Task",
      readPermission: "task.read",
      writePermission: "task.write",
      listDto: "TaskRow",
      detailDto: "TaskDetail",
      createDto: "TaskWrite",
      updateDto: "TaskWrite",
      enableArchive: true,
      enableTransitions: true,
      enableHistory: true,
    }),
  },
  ui: {
    defaultRoute: "tasks",
    routes: {
      tasks: { path: "/tasks", view: "taskList" },
      taskNew: { path: "/tasks/new", view: "taskForm" },
      taskDetail: { path: "/tasks/:id", view: "taskDetail", params: { id: f.string({ required: true }) } },
    },
    navigation: [{ items: [{ label: "Tasks", route: "tasks" }] }],
    views: {
      taskList: view.list({
        title: "Tasks",
        source: "tasks",
        columns: [{ field: "title", sortable: true }, { field: "status" }],
        onRowClick: { kind: "navigate", route: "taskDetail", params: { id: e.field("id") } },
      }),
      taskDetail: view.detail({
        title: "Task",
        source: "tasks",
        titleField: "title",
        sections: [
          { id: "main", title: "Details", kind: "fields", fields: [{ field: "estimate" }] },
          { id: "history", title: "History", kind: "history" },
        ],
      }),
      taskForm: view.form({
        title: "Task",
        submitOperation: "tasks",
        mode: "createOrEdit",
        sections: [{ fields: [{ field: "title" }, { field: "projectId" }, { field: "estimate" }] }],
      }),
    },
  },
}) satisfies AppSpec;

/** The base app with some top-level sections replaced. */
export function withApp(overrides: Partial<AppSpec>): AppSpec {
  return { ...base, ...overrides };
}

/** A Task entity with some of its definition replaced. */
export function taskWith(overrides: Partial<Omit<EntityDef, "kind">>): EntityDef {
  return {
    kind: "entity",
    label: "Task",
    traits: ["timestamps", "versioned", "archivable", "auditable"],
    stateMachine: "TaskFlow",
    fields: taskFields,
    relations: taskRelations,
    ...overrides,
  };
}

export function diagnose(spec: AppSpec): readonly Diagnostic[] {
  return validateApp(spec).diagnostics;
}

/** Asserts that validation reports `code`, optionally at a path containing `pathPart`, and returns it. */
export function expectDiagnostic(spec: AppSpec, code: string, pathPart?: string): Diagnostic {
  const diagnostics = diagnose(spec);
  const found = diagnostics.find((d) => d.code === code && (pathPart === undefined || d.path.includes(pathPart)));
  assert.ok(found, `Expected ${code}${pathPart !== undefined ? ` at *${pathPart}*` : ""}, got:\n${formatDiagnostics(diagnostics)}`);
  return found;
}

export function expectClean(spec: AppSpec): void {
  const diagnostics = diagnose(spec);
  assert.equal(diagnostics.length, 0, formatDiagnostics(diagnostics));
}

export function compile(spec: AppSpec): AppIR {
  const result = compileToIR(spec);
  if (!result.ok) {
    assert.fail(`Specification did not compile:\n${formatDiagnostics(result.diagnostics)}`);
  }
  return result.ir;
}
