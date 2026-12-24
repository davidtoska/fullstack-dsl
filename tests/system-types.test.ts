import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { supportServer } from "../examples/apps/support/server.ts";
import {
  defineClient,
  defineCompactClient,
  defineCompactServer,
  defineEntity,
  defineFeatureClient,
  defineFeatureServer,
  defineServer,
  defineStateMachine,
  defineSystem,
  dto,
  f,
  features,
  op,
} from "../examples/toolkit/index.ts";

/**
 * What the editor catches when a client is written against a server.
 *
 * As in `compact-types.test.ts`: the type checker must object to the very line
 * below each `@ts-expect-error`. The mistakes are never run.
 */

// -- Level 1 ------------------------------------------------------------------

const server = defineServer({
  app: { id: "t", name: "T", version: "1.0.0" },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  entities: {
    Task: defineEntity({
      label: "Task",
      stateMachine: "TaskFlow",
      fields: { title: f.string({ required: true, maxLength: 80 }), status: f.string({ maxLength: 10 }), cost: f.int(), secretNote: f.string({ maxLength: 80 }) },
    }),
  },
  stateMachines: {
    TaskFlow: defineStateMachine({ entity: "Task", initial: "open", states: [{ name: "open", label: "Open" }, { name: "done", label: "Done" }], transitions: [{ action: "finish", label: "Finish", from: "open", to: "done" }] }),
  },
  dtos: {
    TaskRow: dto.fromEntity({ sourceEntity: "Task", direction: "read", pick: ["title", "status"], includeMeta: ["id"] }),
    TaskPage: dto.fromEntity({ sourceEntity: "Task", direction: "read", omit: ["secretNote"], includeMeta: true }),
    TaskWrite: dto.fromEntity({ sourceEntity: "Task", direction: "write", pick: ["title", "cost"] }),
    Wish: dto.define({ direction: "write", fields: { text: f.string({ maxLength: 80 }) } }),
  },
  operations: {
    tasks: op.resource({ entity: "Task", readPermission: "task.read", writePermission: "task.write", listDto: "TaskRow", detailDto: "TaskPage", createDto: "TaskWrite", updateDto: "TaskWrite" }),
    wish: op.command({ auth: { kind: "authenticated" }, inputDto: "Wish", steps: [] }),
  },
  security: {
    tenancy: { mode: "single" },
    authSchemes: [{ kind: "sessionCookie", ttlMinutes: 60 }],
    permissions: { "task.read": { description: "Read" }, "task.write": { description: "Write" } },
    roles: { member: { label: "Member", grants: { "task.read": true, "task.write": true } } },
  },
});

const shell = { label: "Web", platform: "web", roles: ["member"], navigation: [] } as const;
const home = { defaultRoute: "home", routes: { home: { path: "/", view: "main" } } } as const;

const good = defineClient(server, {
  ...shell,
  defaultRoute: "home",
  routes: { home: { path: "/", view: "main", permission: "task.read" }, page: { path: "/:id", view: "page" }, new: { path: "/new", view: "form" }, wish: { path: "/wish", view: "wish" } },
  views: {
    main: { kind: "listView", title: "Tasks", source: "tasks", columns: [{ field: "title", linkToRoute: "page" }, { field: "status" }] },
    page: {
      kind: "detailView",
      title: "Task",
      source: "tasks",
      titleField: "title",
      headerActions: [{ id: "finish", label: "Finish", target: { kind: "triggerTransition", stateMachine: "TaskFlow", action: "finish" } }],
      sections: [{ id: "a", title: "A", kind: "fields", fields: [{ field: "cost" }] }],
    },
    form: { kind: "formView", title: "Task", submitOperation: "tasks", mode: "create", sections: [{ fields: [{ field: "title" }, { field: "cost" }] }] },
    wish: { kind: "formView", title: "Wish", submitOperation: "wish", mode: "create", sections: [{ fields: [{ field: "text" }] }] },
  },
});

function level1(): void {
  // @ts-expect-error "guest" is not a role of the server
  defineClient(server, { ...shell, ...home, roles: ["guest"], views: { main: { kind: "dashboardView", title: "M", widgets: [] } } });
  // @ts-expect-error a client is made for someone
  defineClient(server, { ...shell, ...home, roles: [], views: { main: { kind: "dashboardView", title: "M", widgets: [] } } });

  defineClient(server, {
    ...shell,
    ...home,
    views: {
      main: {
        kind: "listView",
        title: "Tasks",
        source: "tasks",
        // @ts-expect-error cost is a field of Task, but the list's DTO does not carry it
        columns: [{ field: "cost" }],
      },
    },
  });
  defineClient(server, {
    ...shell,
    ...home,
    views: {
      main: {
        kind: "detailView",
        title: "Task",
        source: "tasks",
        titleField: "title",
        // @ts-expect-error the detail DTO omits secretNote
        sections: [{ id: "a", title: "A", kind: "fields", fields: [{ field: "secretNote" }] }],
      },
    },
  });
  defineClient(server, {
    ...shell,
    ...home,
    views: {
      // @ts-expect-error status is not in what the form's operation accepts
      main: { kind: "formView", title: "Task", submitOperation: "tasks", mode: "create", sections: [{ fields: [{ field: "status" }] }] },
    },
  });
  defineClient(server, {
    ...shell,
    ...home,
    views: {
      // @ts-expect-error there is no operation "taks"
      main: { kind: "listView", title: "Tasks", source: "taks", columns: [] },
    },
  });
  defineClient(server, {
    ...shell,
    ...home,
    views: {
      main: {
        kind: "listView",
        title: "Tasks",
        source: "tasks",
        columns: [{ field: "title" }],
        // @ts-expect-error the client has no route "detail"
        onRowClick: { kind: "navigate", route: "detail" },
      },
    },
  });
  defineClient(server, {
    ...shell,
    ...home,
    views: {
      main: {
        kind: "listView",
        title: "Tasks",
        source: "tasks",
        columns: [{ field: "title" }],
        // @ts-expect-error TaskFlow has no transition "finnish"
        rowActions: [{ id: "x", label: "X", target: { kind: "triggerTransition", stateMachine: "TaskFlow", action: "finnish" } }],
      },
    },
  });
  defineClient(server, {
    ...shell,
    defaultRoute: "home",
    // @ts-expect-error the client has no view "mian"
    routes: { home: { path: "/", view: "mian" } },
    views: { main: { kind: "dashboardView", title: "M", widgets: [] } },
  });
  defineClient(server, {
    ...shell,
    defaultRoute: "home",
    // @ts-expect-error "task.raed" is not a permission of the server
    routes: { home: { path: "/", view: "main", permission: "task.raed" } },
    views: { main: { kind: "dashboardView", title: "M", widgets: [] } },
  });
  defineClient(server, {
    ...shell,
    // @ts-expect-error the start page must be a route of the client
    defaultRoute: "start",
    routes: { home: { path: "/", view: "main" } },
    views: { main: { kind: "dashboardView", title: "M", widgets: [] } },
  });
  // @ts-expect-error a system needs at least one client
  defineSystem({ server, clients: {} });
}

// -- Level 2 ------------------------------------------------------------------

const phone = { label: "App", platform: "mobile" } as const;

function level2(): void {
  defineCompactServer({
    app: { id: "a", name: "A", version: "1.0.0" },
    tenancy: "single",
    entities: {
      Note: {
        label: "Note",
        fields: { text: f.string({ maxLength: 80 }) },
        access: { read: true },
        // @ts-expect-error a server has no screens
        list: ["text"],
      },
    },
    roles: { admin: { label: "A", admin: true } },
  });

  defineCompactServer({
    app: { id: "a", name: "A", version: "1.0.0" },
    tenancy: "single",
    entities: { Note: { label: "Note", fields: { text: f.string({ maxLength: 80 }) }, access: { read: true } } },
    roles: { admin: { label: "A", admin: true } },
    // @ts-expect-error nor a start page
    home: "Note",
  });

  // @ts-expect-error "client" is not a role of the server
  defineCompactClient(supportServer, { ...phone, roles: ["client"], screens: {} });

  defineCompactClient(supportServer, {
    ...phone,
    roles: ["customer"],
    // @ts-expect-error a customer cannot read Team, so a client for customers cannot show it
    screens: { Team: { list: ["name"] } },
  });
  defineCompactClient(supportServer, {
    ...phone,
    roles: ["agent"],
    // @ts-expect-error an agent can read Team but not change it, so there can be no form
    screens: { Team: { list: ["name"], form: ["name"] } },
  });
  defineCompactClient(supportServer, {
    ...phone,
    roles: ["customer"],
    // @ts-expect-error "sattus" is not a field of Ticket
    screens: { Ticket: { list: ["subject", "sattus"] } },
  });
  defineCompactClient(supportServer, {
    ...phone,
    roles: ["customer"],
    // @ts-expect-error a form takes declared fields only: createdAt is set by the server
    screens: { Ticket: { form: ["subject", "createdAt"] } },
  });
  defineCompactClient(supportServer, {
    ...phone,
    roles: ["customer"],
    screens: { Ticket: { list: ["subject"] } },
    // @ts-expect-error this client does not show Team
    home: "Team",
  });
  defineCompactClient(supportServer, {
    ...phone,
    roles: ["customer"],
    screens: { Ticket: { list: ["subject"] } },
    // @ts-expect-error nor can its menu lead there
    menu: ["Ticket", "Team"],
  });
  defineCompactClient(supportServer, {
    ...phone,
    roles: ["customer"],
    screens: { Ticket: { list: ["subject"] } },
    // @ts-expect-error looks are not part of the specification
    theme: "dark",
  });
}

// -- Level 3 ------------------------------------------------------------------

const crm = { id: "c", name: "C", tenants: "one" } as const;
const contactsOnly = defineFeatureServer({ ...crm, features: [features.contacts()] });

function level3(): void {
  // @ts-expect-error no feature brings Contact
  defineFeatureServer({ ...crm, features: [features.tasks({ about: "Contact" })] });
  // @ts-expect-error the server does not have the feature "tasks"
  defineFeatureClient(contactsOnly, { ...phone, roles: ["member"], features: ["tasks"] });
  // @ts-expect-error level 3 has the roles admin, member and viewer
  defineFeatureClient(contactsOnly, { ...phone, roles: ["agent"], features: ["contacts"] });
}

describe("The types of a system", () => {
  it("accept what is right, and reject each mistake where it stands (checked by `npm run typecheck`)", () => {
    assert.deepEqual(Object.keys(good.views), ["main", "page", "form", "wish"]);
    for (const mistakes of [level1, level2, level3]) assert.equal(typeof mistakes, "function");
  });
});
