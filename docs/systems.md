# One server, several clients

A system is one server that owns all state (data, logic, access, API) and the clients that use it. A client says what one kind of user can do in one application: screens, routes, menu. A system can have one client or many. A client says nothing of colours, components or spacing, so the same client can be given many looks.

| Level | Server | Client | Together |
| ----- | ------ | ------ | -------- |
| 3 | `defineFeatureServer` | `defineFeatureClient` | `defineFeatureSystem` |
| 2 | `defineCompactServer` | `defineCompactClient` | `defineCompactSystem` |
| 1 | `defineServer` | `defineClient` | `defineSystem` |

A client is written against a server that already exists, so its type is computed from that server's:

```ts
export const portal = defineCompactClient(supportServer, {
  label: "My support",
  platform: "mobile",
  roles: ["customer"],                                          // a role of the server
  screens: {
    Ticket: { list: ["subject", "status"], form: ["subject"] }, // fields of Ticket
    // Team: { list: ["name"] }                                 // error: a customer cannot read Team
  },
});
```

## A complete example

At level 2, a service desk and a customer portal:

```ts complete
import { defineCompactClient, defineCompactServer, defineCompactSystem, f } from "fullstack-dsl-toolkit";

const server = defineCompactServer({
  app: { id: "support", name: "Support", version: "0.1.0" },
  tenancy: { mode: "sharedSchema", allowSelfServiceSignup: true },
  entities: {
    Ticket: {
      label: "Ticket",
      pluralLabel: "Tickets",
      traits: ["owned", "timestamps", "versioned"],
      fields: {
        subject: f.string({ label: "Subject", required: true, maxLength: 140, searchable: true }),
        description: f.text({ label: "Description", maxLength: 5000 }),
        priority: f.int({ label: "Priority", min: 1, max: 5 }),
      },
      lifecycle: {
        initial: "open",
        states: { open: { label: "Open", tone: "info" }, solved: { label: "Solved", tone: "success" } },
        transitions: { solve: { label: "Solve", from: "open", to: "solved", permission: "solve" } },
      },
      access: { read: ["own", "all"], write: ["own", "all"], solve: true },
      fieldAccess: { priority: { write: "solve" } },
    },
  },
  roles: {
    admin: { label: "Administrator", admin: true },
    agent: { label: "Agent", can: { Ticket: { read: "all", write: "all", solve: true } } },
    customer: { label: "Customer", can: { Ticket: { read: "own", write: "own" } } },
  },
});

const desk = defineCompactClient(server, {
  label: "Service desk",
  platform: "web",
  roles: ["admin", "agent"],
  screens: {
    Ticket: {
      list: ["subject", "status", "priority", "updatedAt"],
      filters: ["status"],
      detail: ["description", "priority", "createdAt"],
      form: ["subject", "description", "priority"],
    },
  },
});

const portal = defineCompactClient(server, {
  label: "My support",
  platform: "mobile",
  roles: ["customer"],
  screens: {
    Ticket: { list: ["subject", "status"], detail: ["description"], form: ["subject", "description"], newLabel: "Ask for help" },
  },
});

export default defineCompactSystem({ server, clients: { desk, portal } });
```

`npx fullstack-dsl init my-system --system` writes one like it, in one file. When it grows, put the server in `server.ts` and each client in a file under `clients/`: every file can then be read and checked by itself.

At level 3 the server and the clients list features. A client names the features it shows, of those the server has:

```ts complete
import { defineFeatureClient, defineFeatureServer, defineFeatureSystem, features } from "fullstack-dsl-toolkit";

const contacts = features.contacts();
const tasks = features.tasks({ about: "Contact" });

const server = defineFeatureServer({ id: "crm", name: "CRM", tenants: "many", features: [contacts, tasks] });

export default defineFeatureSystem({
  server,
  clients: {
    office: defineFeatureClient(server, { label: "Office", platform: "web", roles: ["admin", "member"], features: ["contacts", "tasks"] }),
    field: defineFeatureClient(server, { label: "Field", platform: "mobile", roles: ["viewer"], features: ["tasks"], home: "Task" }),
  },
});
```

## What stands where

| | On the server | On a client |
| --- | --- | --- |
| Level 2 | Everything of [an entity](level-2.md#an-entity) but its screens; `roles`, `tenancy`, `security`; under `extend`, all but routes, views and navigation | `label`, `description`, `platform` (`"web"`, `"mobile"`, `"desktop"`), `roles`, `screens` by entity, `home`, `menu`, `ui`; under `extend`, `routes`, `views` and `navigation` |
| Level 3 | Everything of [`defineFeatureApp`](level-3.md#reference) but `home` and `menu` | `label`, `platform`, `roles`, `features`, `home`, `menu` |

The screens of an entity on a client are `list`, `filters`, `sort`, `empty`, `detail`, `subtitle`, `summary`, `related`, `form`, `create`, `newLabel`, `path` and `menu`, as at level 2. An entity can leave them to the conventions here too, with `screens: { Ticket: { screens: "auto" } }`. They then follow from the fields, and from what the client's roles may see and write. What you write beside it stands as you wrote it.

At level 1, `defineServer` holds what `defineApp` does but for `ui`, and `defineClient` holds that.

## What is checked

| Level | What the editor rejects |
| ----- | ----------------------- |
| 3 | A feature the server does not have; on the server, a feature that refers to an entity no feature brings |
| 2 | Unknown roles, entities, fields and relations; an entity none of the client's roles can read; a form none of them can save; a start page or menu item the client does not show |
| 1 | Unknown roles, permissions, operations and transitions; a field the operation's DTO does not carry; a route or view the client does not have |

[`tests/system-types.test.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/system-types.test.ts) holds the rejected lines. `compileSystem` checks the rest and gives one `AppIR` per client, all with the same server in them. [`examples/apps/support/`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/support/system.ts) is a service desk, a customer portal and an overview for the administrator on one server (level 2), [`examples/apps/crm/system.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/crm/system.ts) an office and a field client (level 3).

Leaving a field out of a client does not protect it: access is decided by the server, and whoever may read a record can read every field its DTO carries, unless [the field asks for more](security.md#access-per-field).

## Running it

The `go` target turns a system into one program with one database. Each client has its own pages under its own address, `/desk/` and `/portal/`; `/` leads a signed-in user to a client made for them and offers everyone else the choice.

```bash
npm run demo:support    # Build, start and seed the three clients at http://127.0.0.1:8080 (needs Go)
```

- **Signing in is shared.** One account and one session cover every client. A client lets in only its `roles`; anyone else gets a 403 and a link to the client that is theirs.
- **Access is the server's.** What a role may do to which rows is the same through every client. The role list of a client decides which pages are offered, and is not a substitute for a permission.
- **Workspaces are created where the administrator belongs.** Sign-up is offered only by clients that admit the `isAdmin` role, and at least one client must (`GO_NO_ADMIN_CLIENT`). The people of a client without that role, such as customers, cannot register there: an administrator adds them.
- **A client's name is its address**, in kebab-case, so two names may not come out the same (`GO_CLIENT_NAME`).

The command line takes a system like any application: `sqlite` and `openapi` are written once, `ir` once per client. A generator says whether it can take a system through `TargetGenerator.system`; run them with `runSystemGenerators(system, [...])`.

## Clients of their own

The pages above come from the Go server itself. The targets `elm` and `react` write an application for the browser for each client instead, which talks to the same server through its [JSON API](go-target.md#the-json-api):

```bash
npm run demo:support -- --clients elm     # Three Elm applications and one Go server (needs Go and Elm 0.19.3)
npm run demo:support -- --clients react   # The same three in React and TypeScript (needs Go)
```

The server is at port 8080, and the clients at 9001, 9002 and 9003. In your own project:

```bash
npx fullstack-dsl system.ts --generators fullstack-dsl-toolkit/generators --targets go,elm
```

- Each client gets a folder, such as `elm/desk/`, with a README that says how to build it. A folder of files is all it is; any web server will do.
- `config.js` says where the server is. It is written once, and is yours after that. The server must let the client in, with `-api-origins`, and both must be on the same site, since the session is a cookie.
- Both do the same: signing in, lists with search and filters, the page of a record, its transitions, and forms. They leave out boards, dashboards, related lists, history, and amounts of money in forms, and say so (`CLIENT_…` in [diagnostics.md](diagnostics.md#the-clients)). Signing up, members and passwords are on the server's own pages.
- What the clients have in common is worked out once, in `examples/generators/client/plan.ts`. That is the place to begin for a client in another language.

## Not there yet

`platform` is recorded but does not change what is generated, and every client uses the same stylesheet. A client for a phone's own app store is built by hand against the JSON API.
