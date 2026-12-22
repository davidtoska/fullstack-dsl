# fullstack-dsl

An **implementation-agnostic TypeScript DSL and canonical Intermediate Representation (IR)** for specifying production-ready fullstack applications—entities, relations, DTOs, business logic, state machines, API contracts, security, background jobs, and client views—once, and compiling them to any target stack.

---

## Design Philosophy

1. **Specify *what*, never *how*.**
   A specification never mentions SQL dialects, HTTP frameworks, HTML/CSS, Elm, Go, React, or Rust. Every concept is semantic (`Money`, `Ref`, `StateMachine`, `RowPolicy`, `ListView`, `FormView`, `Outbox`, `Idempotency`).
2. **No JavaScript closures in business logic.**
   Closures like `(row) => row.total > 0` cannot be reliably translated to SQL `WHERE`/`CHECK` clauses, Go handlers, Elm client validators, or Rust services. Instead, all predicates, guards, computed fields, and UI visibility conditions are authored with a **statically typed, JSON-serializable Expression AST** (`e.and(...)`, `e.gte(...)`, `e.ctx.actorId`).
3. **Explicit DTO boundaries.**
   Persistence entities and wire DTOs are separate. Projected DTOs (`dto.fromEntity`) enforce compile- and validation-time guarantees—including failing compilation if a `read` DTO accidentally exposes a `writeOnly` or `privacy: "secret"` field.
4. **Production primitives are first-class.**
   Multi-tenancy, optimistic concurrency (`versioned` + 3-way conflict resolution), idempotency keys, gap-free sequences, audit trails, row-level access scopes (`own`/`team`/`department`/`tenant`/`all`), ABAC rules, transactional outbox, durable retryable jobs, cron schedules, file uploads, and HMAC-verified webhooks are built into the core schema.
5. **Typed escape hatches for bespoke code.**
   Real production systems always have 5–10% custom logic (PDF layout, payment SDKs, custom visualizations). `defineHook(...)`, `externalPorts`, and `view.custom(...)` define strict typed contracts at the boundary so generated code delegates cleanly to handwritten modules (`mode: "scaffoldOnce"`).
6. **Two-stage architecture (`Authoring DSL → Canonical IR → Target Generators`).**
   - **Authoring layer**: Ergonomic TypeScript builders with strict type inference (`src/core/`, `src/dsl/`), on [three levels](#three-levels).
   - **Compiler frontend**: Cross-layer semantic validation + deterministic, content-hashed JSON IR (`src/compiler/`).
   - **Target generators**: Pluggable `TargetGenerator` modules that consume only `AppIR` and emit virtual files (`database`, `backend`, `frontend`, `contract`, `docs`).
7. **Implications are decided once, in the compiler.**
   A terse spec implies a lot: `traits: ["timestamps"]` implies columns, a projected DTO implies a wire shape, one `op.resource(...)` implies a family of endpoints. Those answers live in `AppIR.resolved`, so the SQL schema, the OpenAPI contract, and every future backend or client generator describe the *same* `createdAt`, the same required fields, and the same routes—instead of each re-deriving them slightly differently.

---

## Project Layout

```text
fullstack-dsl/
├── package.json
├── tsconfig.json
├── tsconfig.build.json
├── src/
│   ├── index.ts                  # Public API barrel (DSL + compiler; no target generators)
│   ├── cli.ts                    # Command-line compiler: spec module -> files on disk
│   ├── core/
│   │   ├── locale.ts             # LocalizedText (`en`, `nb`, ...) & I18nConfig
│   │   ├── diagnostics.ts        # Structured compiler errors/warnings
│   │   ├── naming.ts             # snake/kebab/camel/Pascal case, pluralization, "did you mean"
│   │   ├── types.ts              # Semantic domain types (`t.*`, `f.*`) + TS type inference
│   │   ├── expr.ts               # Typed, JSON-serializable Expression AST (`e.*`)
│   │   └── origins.ts            # Where each part of an expanded spec was written; moves diagnostics back there, level by level
│   ├── dsl/                      # The three levels; each compiles to the one below (see dsl/README.md)
│   │   ├── level-3-features/     # Finished features behind a small API
│   │   │   ├── types.ts          # `FeatureApp`, `Feature`
│   │   │   ├── expand.ts         # Level 3 -> level 2
│   │   │   ├── features/         # The catalogue, one file per feature: contacts, tasks
│   │   │   ├── expand-system.ts  # The same for one server with several clients
│   │   │   └── index.ts          # `defineFeatureApp(...)`, `defineFeature(...)`, `defineFeatureServer/Client/System(...)`
│   │   ├── level-2-compact/      # Entities with conventions: a smaller type that expands to `AppSpec`
│   │   │   ├── types.ts          # `CompactApp`, `CompactEntity`: fields, lifecycle, access and screens in one place
│   │   │   ├── check.ts          # What the editor checks: names held against what they must be one of
│   │   │   ├── expand.ts         # Compact -> `AppSpec`, recording what each part was written from
│   │   │   ├── client.ts         # Server and clients divided; a client's type is computed from its server's
│   │   │   ├── expand-system.ts  # Compact system -> `SystemSpec`
│   │   │   └── index.ts          # `defineCompactApp(...)`, `defineCompactServer/Client/System(...)`
│   │   └── level-1-spec/         # The full format: can express nearly any application
│   │       ├── entity.ts         # Entities, traits, relations, indexes, FTS, invariants, sequences
│   │       ├── dto.ts            # Projected & standalone DTO definitions
│   │       ├── logic.ts          # State machines, transactional effect pipelines, custom hooks
│   │       ├── security.ts       # Auth schemes, tenancy, RBAC, row policies, audit/PII rules
│   │       ├── api.ts            # Queries, commands, resources, streams, uploads, webhooks
│   │       ├── async.ts          # Domain events, outbox, durable jobs, schedules, external ports
│   │       ├── view.ts           # Semantic UI views, routes, navigation, actions, reactivity
│   │       ├── client.ts         # `defineServer/Client/System(...)`: one server, several clients typed against it
│   │       └── app.ts            # Root `AppSpec` & `defineApp(...)`
│   ├── compiler/
│   │   ├── resolve.ts            # Lowering: trait fields, DTO wire shapes, resource -> actions + HTTP
│   │   ├── scope.ts              # Expression scope checking (what `self`, `input`, bindings contain)
│   │   ├── validate.ts           # Cross-layer reference validator
│   │   ├── validate-semantics.ts # Deeper rules: defaults, state machines, DTOs, pipelines, views
│   │   ├── validate-security.ts  # Access control and tenancy must be enforceable, not just well-formed
│   │   ├── validate-values.ts    # Numbers, defaults, patterns, currencies, time zones: values that cannot be right
│   │   ├── value-types.ts        # What an expression gives (text, number, date, a value of an enum) and what fits what
│   │   ├── ir.ts                 # Canonical versioned JSON IR + SHA-256 content hash
│   │   ├── system.ts             # `compileSystem`: one server with several clients -> one IR per client
│   │   ├── generator.ts          # `TargetGenerator` plugin contract & collision checker
│   │   └── emit.ts               # Writes generated files (overwrite / scaffold-once / unchanged)
│   ├── generators/               # Built-in targets; consume `AppIR` only
│   │   ├── index.ts              # Registry + the `ir` target (app.ir.json)
│   │   ├── sql/
│   │   │   ├── schema.ts         # AppIR -> dialect-neutral relational model (the schema snapshot)
│   │   │   ├── dialect.ts        # Relational model -> SQLite DDL (the seam for further engines)
│   │   │   └── index.ts          # `sqliteGenerator`
│   │   ├── openapi/
│   │   │   └── index.ts          # `openApiGenerator` (OpenAPI 3.1)
│   │   └── go/
│   │       ├── index.ts          # `goGenerator`: a complete server-rendered Go application
│   │       ├── build.ts          # AppIR -> the model the runtime reads + one HTML template per view
│   │       ├── exprsql.ts        # Expression AST -> SQLite expressions with named parameters
│   │       ├── messages.ts       # The application's own text (sign-in, buttons, errors) in en and nb
│   │       └── runtime/          # The Go runtime, copied into every generated application as is
│   └── examples/
│       ├── invoicing/
│       │   ├── app.ts            # Full multi-tenant B2B invoicing SaaS reference spec
│       │   └── verify.ts         # Compiles the spec and runs every built-in generator in memory
│       ├── helpdesk/
│       │   ├── app.ts            # Small multi-tenant helpdesk SaaS: the spec behind the Go demo
│       │   ├── compact.ts        # The same helpdesk in the compact form, in under half the lines
│       │   ├── demo.ts           # Generates, builds, starts, and seeds the helpdesk
│       │   ├── demo-data.json    # Demo workspaces, members (with their demo sign-ins), customers, tickets
│       │   ├── seed.ts           # Loads the demo data through the application's own pages
│       │   └── harness.ts        # Build/start helpers and a cookie-keeping HTTP client for tests
│       ├── plane/app.ts          # Plane (project management) written in the format, gaps marked `GAP`
│       ├── calcom/app.ts         # Cal.com (scheduling) written in the format
│       ├── ghost/app.ts          # Ghost (publishing) written in the format
│       ├── */compact.ts          # Each of the three again, in the compact form
│       ├── support/              # Level 2: one server (`server.ts`) with two clients (`clients/desk.ts`, `clients/portal.ts`)
│       ├── crm/                  # Level 3: `app.ts`, and `system.ts` with one server and two clients
│       ├── scaffold.ts           # Helper for the three `app.ts` above: list, detail, form, DTOs, routes per entity
│       └── probe.ts              # Pushes a specification through every stage and reports how far it got
├── scripts/
│   └── copy-assets.mjs           # Build step: copies the Go runtime and data files into dist/
└── tests/
    ├── helpers.ts                # Small valid task-tracking spec that tests derive variants from
    ├── levels.test.ts            # The three levels: dependencies only point down, errors climb back up
    ├── system.test.ts            # One server, several clients: same server in each, problems reported on the right side
    ├── system-types.test.ts      # Clients: the lines the type checker must reject, at each level
    ├── dsl.test.ts               # Validation, IR determinism, expression AST, generator contract
    ├── resolve.test.ts           # Trait fields, DTO shapes, action expansion
    ├── validate.test.ts          # One test per family of semantic rules
    ├── values.test.ts            # Expression types, numbers and defaults, field kinds, references never followed before
    ├── mutation.test.ts          # Every name in two examples is misspelled in turn; each must be noticed or listed as free
    ├── sql.test.ts               # DDL assertions + the SQLite schema executed in a real database
    ├── security.test.ts          # Roles, scopes, row policies, tenancy: defined, resolved, run in SQLite
    ├── openapi.test.ts           # Contract shape, references, conventions
    ├── go.test.ts                # Go target: expression compiler, model, templates, diagnostics
    ├── go-system.test.ts         # One generated server with two clients on one database, used over HTTP
    ├── field-access.test.ts      # Access per field: types, diagnostics, and a running server tried from every side
    ├── go-api.test.ts            # The JSON API of generated applications, every answer held against its `openapi.json`
    ├── go-app.test.ts            # The generated Go application built, started, and used over HTTP (hand-written and compact)
    ├── compact.test.ts           # Compact form: same application as by hand, each convention, where problems are reported
    ├── compact-types.test.ts     # Compact form: the lines the type checker must reject
    ├── compact-oss.test.ts       # Plane, Cal.com, Ghost in the compact form, each held against the one written by hand
    ├── oss-examples.test.ts      # Plane, Cal.com, Ghost, both ways: compiled, generated, built; Plane used as three roles
    └── emit.test.ts              # Writing files to disk
```

---

## Three levels

The same application can be written at three levels. Each compiles to the one below, and only level 1 goes on to the IR and the generators.

| Level | Entry point | What it is |
| ----- | ----------- | ---------- |
| 3 | `defineFeatureApp` | Finished fullstack features behind a small API; roles, sign-in and tenancy are chosen |
| 2 | `defineCompactApp` | Entities in one place; DTOs, permissions, views and routes follow by convention. See [the compact form](#the-compact-form) |
| 1 | `defineApp` | Everything spelled out; can express nearly any application |

A whole multi-tenant CRM at level 3 ([`app.ts`](src/examples/crm/app.ts)):

```ts
export const crm = defineFeatureApp({
  id: "crm",
  name: "CRM",
  locales: ["en", "nb"],
  tenants: "many",
  features: [features.contacts(), features.tasks({ about: "Contact" })],
});
```

[`src/dsl/README.md`](src/dsl/README.md) says what belongs at which level.

### One server, several clients

A system is one server that owns all state (data, logic, access, API) and the clients that use it. A client says what one kind of user can do in one application: screens, routes, menu. It says nothing of colours, components or spacing, so the same client can be given many looks.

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

| Level | What the editor rejects |
| ----- | ----------------------- |
| 3 | A feature the server does not have; on the server, a feature that refers to an entity no feature brings |
| 2 | Unknown roles, entities, fields and relations; an entity none of the client's roles can read; a form none of them can save; a start page or menu item the client does not show |
| 1 | Unknown roles, permissions, operations and transitions; a field the operation's DTO does not carry; a route or view the client does not have |

[`tests/system-types.test.ts`](tests/system-types.test.ts) holds the rejected lines. `compileSystem` checks the rest and gives one `AppIR` per client, all with the same server in them. [`src/examples/support/`](src/examples/support/system.ts) is a service desk and a customer portal on one server (level 2), [`src/examples/crm/system.ts`](src/examples/crm/system.ts) an office and a field client (level 3).

Leaving a field out of a client does not protect it: access is decided by the server, and whoever may read a record can read every field its DTO carries, unless [the field asks for more](#access-per-field).

**Running it.** The `go` target turns a system into one program with one database. Each client has its own pages under its own address, `/desk/` and `/portal/`; `/` leads a signed-in user to a client made for them and offers everyone else the choice.

```bash
npm run demo:support    # Build, start and seed the two clients at http://127.0.0.1:8080 (needs Go)
```

- **Signing in is shared.** One account and one session cover every client. A client lets in only its `roles`; anyone else gets a 403 and a link to the client that is theirs.
- **Access is the server's.** What a role may do to which rows is the same through every client. The role list of a client decides which pages are offered, and is not a substitute for a permission.
- **Workspaces are created where the administrator belongs.** Sign-up is offered only by clients that admit the `isAdmin` role, and at least one client must (`GO_NO_ADMIN_CLIENT`).
- **A client's name is its address**, in kebab-case, so two names may not come out the same (`GO_CLIENT_NAME`).

The command line takes a system like any application: `sqlite` and `openapi` are written once, `ir` once per client. A generator says whether it can take a system through `TargetGenerator.system`; run them with `runSystemGenerators(system, [...])`.

**Not there yet.** The clients are server-rendered web pages: `platform` is recorded but does not change what is generated, and every client uses the same stylesheet. A client of another kind, such as a mobile app, is built by hand against the [JSON API](#the-json-api).

---

## Quick Start

Requires **Node.js 22.18+ / 24+** (native TypeScript execution) and npm. **Go 1.26+** is needed only to build and run what the `go` target generates; without it the end-to-end tests are skipped.

```bash
npm install
npm run check       # Runs TypeScript typecheck + test suite + invoicing example
```

Individual commands:

```bash
npm run typecheck   # Strict tsc --noEmit (exactOptionalPropertyTypes, noUncheckedIndexedAccess)
npm test            # Run node:test suite
npm run example     # Validate & compile the invoicing SaaS example, run all generators in memory
npm run build       # Emit dist/ + .d.ts declarations
npm run demo:support    # The same for one server with two clients
npm run demo:helpdesk   # Generate, build, start, and seed the helpdesk example (needs Go); `-- --compact` for the compact file
npm run generate:compact  # Write everything generated from the compact helpdesk to generated/helpdesk-compact/
npm run probe:oss       # Plane, Cal.com, and Ghost through every stage; add `-- --run` to build and start them
npm run probe:oss-compact  # The same three, from their compact files
```

---

## Generating Code

```bash
npm run generate:example    # invoicing example -> generated/invoicing/
npm run generate:helpdesk   # helpdesk example, including the Go application -> generated/helpdesk/
npm run generate -- path/to/app.ts --out generated/my-app --targets sqlite,openapi
npm run generate -- path/to/app.ts --check    # validate only, write nothing
```

The module must export the result of `defineApp(...)` (as the default export, as its only spec, or named with `--export`). Output for the invoicing example:

```text
generated/invoicing/
├── ir/app.ir.json                          # canonical IR, for generators in any language
├── database/sqlite/schema.sql              # SQLite DDL
├── database/sqlite/schema.snapshot.json    # dialect-neutral relational model (diffable)
└── contract/openapi.json                   # OpenAPI 3.1
```

Generation is deterministic and idempotent: a second run reports every file as `unchanged`, and the same files come out whether the IR was just compiled or read back from `app.ir.json`. Nothing is written if the spec has errors.

| Target     | Generator id   | Emits |
| ---------- | -------------- | ----- |
| `ir`       | `ir`           | The canonical `AppIR` document |
| `sqlite`   | `sql-sqlite`   | Tables, constraints, indexes, FTS5 full-text search, append-only audit trigger |
| `openapi`  | `openapi`      | Every resolved action as an HTTP operation, with JSON Schemas for all DTOs |
| `go`       | `go`           | A complete server-rendered application: Go, `html/template`, SQLite. See [below](#a-running-application-the-go-target) |

Without `--targets`, the first three are generated. A whole application is asked for by name (`--targets go`), because not every specification is one a given target can build.

SQLite is the only database target for now. The schema is first built as a dialect-neutral relational model (the snapshot), so another engine is a new renderer in `dialect.ts`, not a new generator.

Generators are plain objects implementing `TargetGenerator`; use them programmatically with `runGenerators(ir, [{ generator, options }])` and `writeGeneratedFiles(files, outDir)`.

---

## A running application: the Go target

`--targets go` turns a specification into an application you can start: sign-in, workspaces (tenants), members and roles, lists, detail pages, forms, state transitions, and an audit trail.

```bash
npm run demo:helpdesk                      # http://127.0.0.1:8080, English
npm run demo:helpdesk -- --locale nb       # Norwegian
npm run demo:helpdesk -- --addr 127.0.0.1:9000 --reset
```

The demo generates `generated/helpdesk/app/`, builds it with `go build`, starts it, and fills it with two workspaces through its own pages. Who can sign in, and with what, is in [`src/examples/helpdesk/demo-data.json`](src/examples/helpdesk/demo-data.json).

### What is generated

```text
generated/helpdesk/app/
├── *.go, go.mod, go.sum          # the runtime: identical for every application
├── templates/layout.html, ...    # shared layout and partials, sign-in, members
├── static/app.css
├── app.model.json                # from the spec: entities, roles, access rules, transitions, views, routes
├── schema.sql                    # from the spec: the SQLite schema, including identity tables
├── openapi.json                  # from the spec: the JSON API this application serves
└── templates/view.<name>.html    # from the spec: one html/template per view
```

- **Pure Go, server-side only.** `net/http` for routing, `html/template` for every page, `database/sql` for storage. The one dependency is a pure-Go SQLite driver (`modernc.org/sqlite`, no cgo). No JavaScript is sent to the browser: confirmations are `<details>` elements, every action is a form post, and the content security policy allows no script at all.
- **One binary.** Templates, stylesheet, model, and schema are embedded. `./app -addr 127.0.0.1:8080 -db app.db` creates the database on first start.
- **Rules are evaluated by the database.** Row policies, guards, visibility conditions, and assigned values are compiled from the expression AST to SQLite expressions with named parameters. A row rule is part of the `WHERE` clause of every statement that touches the entity; there is no second implementation of the expression language in Go.

### What it enforces

| | |
| --- | --- |
| **Tenant isolation** | Every statement on a `tenantScoped` entity is bound to the signed-in user's tenant, whatever their role. References are checked against the tenant too, and the schema's composite foreign keys refuse what would slip through. |
| **Scopes** | `own` / `team` / `department` grants become `owner_id = me`, `team_id = my team`, ... A record outside one's scope is *not found*, not *forbidden*: its existence is not revealed. |
| **Who owns a record** | Owner, team, tenant, and `created_by` are stamped from the signed-in user. A request cannot supply them, nor any other field the write DTO does not accept. |
| **State machines** | A transition runs as one `UPDATE` bound to the source state, the guard, and the actor's row access, with its `setFields` effects and an audit entry in the same transaction. `lockFields` and `readOnlyRecord` are honoured by the edit form and the server. |
| **Optimistic locking** | A `versioned` entity's edit form carries the version; saving over someone else's change is refused with the typed values kept. |
| **Validation** | Types, lengths, ranges, enums, and references are checked on input. The database's constraints are the backstop, and their failures come back as messages on the right field. |
| **Plan limits** | A limit says what it counts. The members page refuses the user beyond the plan's seats, and a new row of a limited entity is refused once the workspace has used what its plan allows, in all or this month. Counted inside the write transaction. |
| **Sign-in** | Passwords as PBKDF2-HMAC-SHA256 (600 000 iterations); sessions as random tokens stored only as a SHA-256 digest, in an `HttpOnly`, `SameSite` cookie; failed sign-ins throttled; cross-site form posts rejected (`http.CrossOriginProtection`). |

### The JSON API

The application answers the operations of the specification over HTTP, beside its pages and by the same rules: scopes, row filters, state machines, plan limits, and the audit trail are the same code. In a system there is one API for all clients. `openapi.json` in the generated directory describes exactly what is served; `contract/openapi.json` from the `openapi` target describes the whole specification, whoever implements it.

```bash
curl -c jar -H 'Content-Type: application/json' -d '{"email":"...","password":"..."}' http://127.0.0.1:8080/api/session
curl -b jar 'http://127.0.0.1:8080/api/tickets?status=open&sort=-updatedAt&limit=20'
```

- **Signing in** is `POST /api/session`. It sets the same session cookie as the pages use, and answers with the user, their roles, and their permissions. `GET` says who is signed in, `DELETE` signs out.
- **`PUT` replaces.** A property that is left out goes back to its default, or to null. Send back what was read, with the changes. A `versioned` record must come with the `version` last read; a stale one is a 409 with the record as it is now in `current`.
- **Everything in the write DTO can be written** by whoever may write the record, also what a given client does not show on its form, unless the specification says otherwise with [access per field](#access-per-field). A field the caller may not see is absent from answers (`null` would say it has no value) and refused as a filter or an order; a value for one they may not set is answered 422 with the code `field_forbidden`. Sending back an unchanged value they can see is fine, and a field they leave out keeps its value. The contract marks such fields with `x-read-permission` and `x-write-permission`; `GET /api/session` lists what the caller holds.
- **Lists** are walked with `cursor`, which stays right while records come and go. Archived records are not listed. A parameter that does not exist is refused, since a misspelt filter would otherwise answer with everything.
- **Nested records** are those the caller may see: a list holds only them, and a single one is null when it is out of reach.
- **A change to a record the caller may not read** afterwards answers 204, without the record.
- **Failures** are RFC 9457 problem documents. `code` is stable; `errors` names every rejected field.
- **A client on another origin** must be let in: `./app -api-origins https://app.example.com`. The session cookie is `SameSite`, so that origin has to be on the same site as the server.

### Identity

Users, tenants, and role assignments are not part of the specification, so the target supplies them: `sys_tenants`, `sys_users`, `sys_user_roles`, and `sys_sessions`, emitted by the SQLite schema builder when asked (`identityTables: true`). An email address belongs to one user, and a user to one tenant. If the specification has an entity that every `team` scope refers to, a user's team is a reference to it.

Whoever creates a workspace gets the role marked `isAdmin` and adds everyone else under *Members*. Where the specification does not allow self-service sign-up (or is single-tenant), the first visitor of a fresh installation creates the one workspace, and the page disappears.

### What it does not do yet

The target reports what it leaves out instead of approximating it. Running it on the invoicing example (moved to shared tables) lists most of these:

| Diagnostic | Meaning |
| ---------- | ------- |
| `GO_TENANCY_NOT_SUPPORTED` *(error)* | `databasePerTenant`. All tenants share one SQLite file |
| `GO_NO_ADMIN_CLIENT` *(error)* | In a system, no client admits a role marked `isAdmin` |
| `GO_CLIENT_NAME` *(error)* | In a system, a client's name gives no usable address, or the same one as another |
| `GO_NO_ADMIN_ROLE` *(error)* | No role is marked `isAdmin`, so nobody could ever sign in |
| `GO_ROUTE_RESERVED` *(error)* | A route uses `/login`, `/logout`, `/signup`, `/settings`, `/static`, `/api`, or `/_` |
| `GO_API_NOT_SERVED` | An operation the JSON API cannot perform: commands, queries, streams, uploads, webhooks, CSV import, or creating a record that requires a field it cannot carry. The address answers 501 |
| `GO_API_FIELD_NOT_SERVED` | A DTO property the JSON API leaves out: computed, struct, list, JSON and file fields, and records nested over a many-to-many relation or in themselves |
| `GO_API_PATH_TAKEN` | An operation whose address is that of a page, or of `/api/session` |
| `GO_VIEW_NOT_SUPPORTED` | Board, dashboard, and custom views; only list, detail, and form views are rendered |
| `GO_SECTION_NOT_SUPPORTED` | Detail sections other than fields, related lists, and history |
| `GO_FIELD_NOT_SUPPORTED` | Struct, list, JSON, and file fields have no column or form control |
| `GO_ENTITY_NOT_SUPPORTED` | An entity with a composite primary key; it has no address |
| `GO_EFFECT_NOT_EXECUTED` | Transition effects other than `setFields` on the record and `assert`: events, jobs, email, notifications. Also every `beforeSave` / `afterSave` step of a resource |
| `GO_EXPRESSION_NOT_SUPPORTED` | An expression SQLite cannot evaluate: regular expressions, `old`/`new`, `all(...)`, aggregates over a many-to-many relation, values of records loaded in a step. **A condition is treated as false**: a guard or access rule that cannot be evaluated denies. A value a transition assigns is not written at all, and the field keeps what it had |
| `GO_ACTION_NOT_SUPPORTED`, `GO_CONDITION_NOT_APPLIED`, `GO_FILTER_NOT_SUPPORTED` | Row and bulk actions; conditional form fields (needs script); filters on other than enums, booleans, and references |
| `GO_AUTH_SCHEME_NOT_SUPPORTED`, `GO_PUBLIC_ROUTE_NOT_SUPPORTED` | Browsers sign in with a session cookie; every page requires signing in |

What it does evaluate: a path through to-one relations (`project.guestViewAllFeatures`) becomes a scalar subquery, and `exists` / `count` / `sum` / `min` / `max` over a one-to-many relation a correlated one. With shared tables every such subquery is held to the row's tenant.

Also not there: custom commands and queries, jobs, schedules, webhooks, rate limits other than on failed sign-ins, email (so no invitations or password reset; an administrator sets a member's first password, and there is no page for changing it yet), changing a workspace's plan, and migrations. The application refuses to start on a database created from a different `schema.sql`.

### How it is tested

`tests/go-app.test.ts` generates the helpdesk, builds it, starts it on a fresh database, loads the demo data through its pages, and then uses it over HTTP as an administrator, a team lead, two agents, a viewer, and the administrator of a second workspace. It asserts what each of them sees and is refused: scopes, the confidentiality rule, tenant isolation, forged requests, the ticket lifecycle, optimistic locking, validation, money, search, archiving, sign-in, throttling, member management, and the plan's seat limit. Finally it opens the database file and checks that no row sits in the wrong tenant and no password or session token is stored. The invoicing example and a single-tenant variant are built and started as well.

## Three open-source applications in the format

To see what the format can hold, three large applications were written in it from their own source code: [`plane/app.ts`](src/examples/plane/app.ts), [`calcom/app.ts`](src/examples/calcom/app.ts), and [`ghost/app.ts`](src/examples/ghost/app.ts). Each file says which tables it covers and marks every place where the format could not say what the application does with a `GAP` comment and what was written instead.

```bash
npm run probe:oss              # validation, SQLite, OpenAPI, Go: how far each one gets
npm run probe:oss -- --run     # also build and start each generated application (needs Go)
npm run probe -- src/examples/ghost/app.ts --verbose   # one of them, with every diagnostic
```

| | Plane | Cal.com | Ghost |
| - | - | - | - |
| What it is | Project management, multi-tenant | Scheduling, public booking pages | Publishing, one site per installation |
| Entities / fields / relations | 23 / 139 / 52 | 18 / 164 / 40 | 25 / 165 / 46 |
| State machines (transitions) | 1 (5) | 1 (4) | 4 (14) |
| Roles / permissions / row policies | 3 / 29 / 10 | 2 / 14 / 15 | 5 / 25 / 5 |
| Validation | 1 warning | 3 warnings | clean |
| SQLite: tables created | 38 | 23 | 39 |
| OpenAPI operations | 130 | 82 | 120 |
| Go: views rendered | 45 of 45 | 40 of 41 | 46 of 47 |
| Go: pages answering after sign-up | 30 | 25 | 28 |

All three compile, SQLite creates every table, and the generated Go applications build and start. The warnings are gaps the validator itself points at: a public query on tenant data (Plane) and states no transition leads to (Cal.com, whose bookings are born either accepted or pending).

**What fits.** The data model, nearly without loss: fields and their limits, enums, references and what happens on delete, composite and natural keys, partial unique indexes (Cal.com's own guard against double booking is one), invariants across columns, full-text search. Lifecycles that a person drives. Roles and what they are granted. Rules about a row that read its own columns, a parent's columns, or its own list of children: "an active member of this project", "a co-author of this post", "the first author". Admin screens: 132 of the 133 views are a list, a detail page, or a form. Webhooks in and out, jobs, schedules, and ports to other systems, as declarations.

**What does not.** In the order it hurt:

1. **Who the user is.** All three have a user with a profile that rules read (a time zone, a role, a status), and all three reference users everywhere. The format has an actor with an id and nothing else. Either a user is a bare uuid nobody can pick from a list (Plane), or it is an entity of your own that nothing ties to who is signed in, so `own` scopes stop working and every rule compares a field by hand (Cal.com, Ghost). Ghost has two kinds of signed-in person, staff and members; the second kind could only be data.
2. **Access through membership, with a role per membership.** Roles are global to a tenant. Plane's role per project and Cal.com's per team decide most of what those products allow. A rule can look through the row's own members, but it cannot follow a relation first ("the event type's team has a membership for me"), and a grant cannot depend on it at all.
3. **Access per field.** Ghost drops a contributor's tags and authors silently and lets only editors change visibility. Policies here are per record and operation.
4. **Logic over sets and over time.** Finding a free slot (Cal.com), archiving everything idle for three months (Plane), sending to everyone a filter matches (Ghost). Steps act on one record, and expressions have no arithmetic on time (`now + notice`). Each became one hook, which is honest but leaves the heart of Cal.com outside the specification.
5. **Lifecycles the format's state machine does not cover.** States that are rows the customer edits (Plane's workflow). A first state that depends on the data (Cal.com). One action with two outcomes (publishing an email-only post in Ghost). And no step can take a transition: a command that cancels a booking has to overwrite the status field, past the guards.
6. **Work at a time taken from a record.** A reminder a day before the meeting, a post published at its own time. A job can be delayed by a fixed number of seconds only, so all three poll.
7. **Many-to-many that means something.** The relation kind exists, and both ends of its join entity are now checked, but nothing uses it: no form edits a post's tags, no rule or view reads through it, and an order within the list (the first author is the primary one) has to be a join entity of your own.
8. **Structure that is data.** Booking questions defined per event type, workflows a customer assembles, filters stored as text. They can be stored as JSON and no more.
9. **Smaller things.** A sequence per parent, or with a prefix taken from one (`PROJ-12`). Uniqueness among the rows not yet deleted. Slugs made unique by counting. A value kept three ways (document, HTML, plain text). Conditions on archive and delete. Public pages addressed by two names (`/username/event`). References to "a row of some table" (polymorphic).

Writing them also found three faults in the generators, all fixed: two full-text indexes with the same name produced a schema SQLite rejected (now `SQL_OBJECT_NAME_COLLISION`); the Go target ignored a resource's save steps without saying so (now `GO_EFFECT_NOT_EXECUTED`); and a value it could not work out for a transition was written to the column as `0` (now the field is left alone). And it is why the Go target learned to evaluate relation paths and aggregates: without them Plane's projects were visible to nobody.

**How much is mechanical.** [`scaffold.ts`](src/examples/scaffold.ts) turns one short description per entity into its DTOs, resource, list, detail page, form, routes, and menu entry. Those descriptions are about 15 % of each file (some 220 of 1 500 lines) and produce 40–52 % of the resulting specification. The helper is local to these examples and no part of the format. Each of the three is also written in the [compact form](#three-open-source-applications-written-both-ways), which needs no helper and takes in the permissions, row rules and lifecycles as well.

`tests/oss-examples.test.ts` keeps all of this true: every rule, guard, and assigned value the Go target compiled for the three is prepared against the generated schema in SQLite, and Plane is run for real: an administrator, a member, a guest, and a second workspace each see exactly the projects and issues the rules give them, in lists and by address.

---

## The IR

`compileToIR(spec)` returns `{ irVersion: "0.2.0", contentHash, spec, resolved }`:

- `spec` is the normalized specification exactly as authored.
- `resolved` spells out what the spec implies:
  - **`entities`** — every stored field in canonical order: primary key, declared fields, then the fields each trait adds (`version`, `createdAt`, `archivedAt`, ...), each tagged with its origin.
  - **`structs`** — value objects with their fields in declared order.
  - **`dtos`** — the wire shape of each DTO: which fields, from where, whether required, whether nullable. A read DTO always serializes every property (absent values are `null`); a write DTO requires only fields that are required *and* have no default.
  - **`actions`** — every callable operation. One `op.resource` becomes `list`, `get`, `create`, `update`, `archive`, `restore`, one action per state-machine transition, `history`, CSV export/import—each with its auth rule, input/output shape, error codes, HTTP binding, and what it does to rows (`rowOperation`).
  - **`security`** — the effective grants of every role (wildcards expanded) and, per entity, how its rows are isolated per tenant and which field decides each row scope. See [Access control and multi-tenancy](#access-control-and-multi-tenancy).

### HTTP conventions

These are decided in the resolver, so the contract and any generated server or client agree on them:

| Concern | Convention |
| ------- | ---------- |
| Paths | `/api/<kebab-case operation>`; a record is `…/{id}`; `transport.http` overrides |
| Update | `PUT` with the full write DTO |
| Transitions | `POST …/{id}/transitions/<kebab-case action>`; `requireReason` takes `{ "reason": … }` in the body |
| Archive / restore | `POST …/{id}/archive`, `POST …/{id}/restore` |
| Paging | Cursor by default (50 per page, at most 200): `?cursor=&limit=` → `{ items, nextCursor }`. Offset: `?page=&pageSize=` → `{ items, page, pageSize, total }` |
| Sort / search / filter | `?sort=field` or `?sort=-field`, `?q=`, and one query parameter per `filterable` field |
| Optimistic concurrency | `version` in the body when the input DTO carries it, otherwise an `If-Match` header; a stale version is `409` |
| Idempotency | Idempotent commands require an `Idempotency-Key` header |
| Errors | RFC 9457 problem documents with a stable `code`; declared error codes are listed under the status of their category |
| Webhooks | `/webhooks/<kebab-case provider>`, public, with the signature header required; accepted with `202` |
| Polled streams | `delivery: "cursorPoll"` is a cursor-paged list; otherwise `text/event-stream` |

### SQL conventions

| Concern | Convention |
| ------- | ---------- |
| Names | Tables are the snake_case plural of the entity (`InvoiceLine` → `invoice_lines`), columns snake_case; `tableNames` overrides. Constraints are `pk_`, `fk_`, `ck_`, `uq_`, `idx_` + table + columns, shortened deterministically beyond 63 characters. An index or full-text index that is given a name keeps it, and two with the same name are an error (`SQL_OBJECT_NAME_COLLISION`) |
| Money | Two columns: `<name>_minor` (bigint) and `<name>_currency` (3 letters), constrained to be null together |
| Enums | `text` with a `CHECK … IN (…)`, so adding a value is not a type migration |
| Types | SQLite ignores declared lengths and has no boolean or JSON type, so `CHECK`s enforce them: `length(col) <= n`, `col IN (0, 1)`, `json_valid(col)` |
| Structs, lists, maps | JSON in a `TEXT` column, validated with `json_valid` |
| Rules | An invariant, field `validate`, or index `where` that only reads the row's own columns becomes a `CHECK` / partial index. Rules needing the request context or another table are reported as `SQL_RULE_NOT_ENFORCED` and left to the application |
| References | Foreign keys with the declared `onDelete`, plus an index on the referencing column. SQLite enforces them only on connections that run `PRAGMA foreign_keys = ON` |
| Tenancy | Only `sharedSchema` tenancy adds `tenant_id`; unique indexes are then per tenant and references between tenant-scoped tables include the tenant, so the database refuses a link into another tenant's rows. With `databasePerTenant` (or `single`) the isolation lives outside the tables |
| Letter case | A string that is `caseInsensitive` (every `f.email()` is, unless it says otherwise) gets `COLLATE NOCASE` on its column, so unique constraints, lookups, and sorting all treat `Kari@Example.com` and `kari@example.com` as one value. It is stored as written |
| Infrastructure | `sys_`-prefixed tables, created only when the spec needs them: audit log (append-only when `immutableLog`), outbox, jobs, idempotency keys, sequence counters, webhook deliveries, comments, attachments, tags |

---

## Validation

`validateApp(spec)` reports structured diagnostics (`severity`, `code`, `path`, `message`). Beyond dangling references it checks, among other things:

- **Expressions** — every `e.field(...)`, `e.input(...)`, `e.param(...)`, and pipeline binding is resolved against what is actually in scope at that point, with "did you mean" suggestions.
- **Entities** — defaults match their type, foreign keys are references, `setNull` targets are nullable, fields do not shadow trait fields.
- **State machines** — states and the status enum agree, no duplicate transitions, dead-end and unreachable states are flagged.
- **DTOs** — no read-only fields in write DTOs, no include cycles, `version` only on versioned entities.
- **Operations** — DTO directions match their role, resources only enable features their entity supports, no two actions share a route.
- **Pipelines** — created records receive their required fields, immutable fields are not reassigned.
- **Views** — fields exist in the DTO the view is bound to, routes have the parameters they are navigated with, forms collect every required field.
- **Security** — grants, scopes, row policies, and tenancy are enforceable; see the next section.

### What TypeScript cannot see

An expression is data, a limit is a `number`, and a field name is a `string`, so the type checker accepts anything in those places. The validator checks what they mean:

| Code | Meaning |
| ---- | ------- |
| `EXPR_TYPE_MISMATCH` | Values of different kinds are compared, combined, or assigned: text with a number, a number where a rule must be true or false, a JSON field used as a value. Checked wherever the specification takes an expression, against what that place needs (a guard is true or false; a value set on a field is of the field's kind) |
| `EXPR_NOT_AN_ENUM_VALUE` | A literal compared with or assigned to an enum is none of its values. Every branch of an `e.ifElse` and every item of an `e.inList` counts. Comes with the nearest value |
| `EXPR_INVALID_LITERAL`, `EXPR_MALFORMED` | A literal is not the date, time, or pattern it is used as; a bare value stands where an expression belongs (`"open"` for `e.lit("open")`) |
| `INVALID_NUMBER` | A size, count, or duration that cannot be: a `maxLength` of zero, a negative time-to-live, a page larger than the largest page, a plan limit below zero. Found by walking the whole specification, so settings added later are covered |
| `INVALID_DEFAULT` | A default its own field would refuse: outside `min`/`max`, too long, not matching the pattern, in a currency the field does not allow |
| `INVALID_PATTERN`, `INVALID_CURRENCY`, `UNKNOWN_CURRENCY` *(warning)*, `INVALID_TIMEZONE`, `INVALID_LOCALE`, `UNKNOWN_LOCALE`, `INVALID_MIME_TYPE` | A regular expression that does not compile; a currency that is no three-letter code, is not among the allowed ones, or is not in use; a time zone or language tag that does not exist; a fallback locale that is not supported; a media type that is not `type/subtype` |
| `FIELD_KIND_UNSUPPORTED` | A field used for something its kind cannot do: a JSON or list field indexed, sorted, or filtered by; a number searched as text; a flag as a heading |
| `PRIMARY_KEY_OPTIONAL`, `STATE_FIELD_NOT_AN_ENUM` | A natural or composite key includes an optional field; the field holding a state machine's state is not an enum |
| `UNKNOWN_FOREIGN_KEY`, `FOREIGN_KEY_NOT_A_REFERENCE`, `MANY_TO_MANY_TARGET_KEY`, `RELATION_CONFLICT` | A `manyToMany` relation names both ends of its join entity: `foreignKey` points back at the entity, and the key on to the target is found when the join has exactly one such reference, or named with `targetKey`. `through` belongs to `manyToMany` only |
| `UNKNOWN_CACHE_TAG` | A command invalidates something that is neither an operation nor a tag a query is cached under |
| `UNKNOWN_FIELD` on `eventIdPath` | A webhook's event id is a path into its input DTO, or a header written `header:<Name>` |
| `QUERY_PARAM_UNUSED` | *(warning)* A query on an entity declares a parameter, or has a placeholder in its address, that neither its filter nor its access rule reads, so every value returns the same rows |

These rules were found by mutation: every name, number, and literal of the five example applications was changed, one at a time, into something that cannot be right, and each change that brought no diagnostic was looked at. [`tests/mutation.test.ts`](tests/mutation.test.ts) keeps the part about names: every string in the helpdesk and invoicing examples that could be a name is misspelled in turn, and a misspelling that passes must be listed there with the reason (an address, an environment variable, a name being given rather than used).

What the validator still takes on trust is the shape TypeScript guarantees: the closed sets (`kind`, a trait, a scope, an HTTP method) and the presence of required properties. A specification loaded as JSON from elsewhere is not checked for that.

---

## Access control and multi-tenancy

Both are part of the specification, and both are checked for being *enforceable*—a spec that only names things that exist can still describe access nobody can decide.

### What you define

```ts
security: {
  tenancy: {
    mode: "sharedSchema",
    // What each limit counts. A plan may only set a limit declared here.
    limits: {
      maxUsers:   { counts: "users" },
      maxTickets: { counts: "rows", entity: "Ticket", per: "month" },
    },
    plans: [{ key: "pro", label: "Pro", features: ["reports"], limits: { maxUsers: 50, maxTickets: 5000 } }],
  },
  permissions: {
    "ticket.read":  { description: "See tickets",   scopes: ["own", "team", "all"] },
    "ticket.close": { description: "Close tickets", scopes: ["team", "all"], sensitive: true },
    "report.view":  { description: "See reports" },                       // not row-scoped
  },
  roles: {
    admin: { label: "Administrator", isAdmin: true, grants: { "*": "all" } },
    lead:  { label: "Team lead", grants: { "ticket.read": "team", "ticket.close": "team", "report.view": true } },
    agent: { label: "Agent",     grants: { "ticket.read": "own" } },
  },
  rowPolicies: [
    // Which field decides the "team" scope, and for which operations.
    { entity: "Ticket", operations: ["read", "update", "transition"], scopeMapping: { teamField: "teamId" } },
    // Attribute-based: a confidential ticket is for its owner and tenant admins only.
    { entity: "Ticket", operations: ["read"],
      rule: e.or(e.not(e.field("confidential")), e.eq(e.field("ownerId"), e.ctx.actorId), e.ctx.isTenantAdmin) },
  ],
}
```

| Concept | How it is declared |
| ------- | ------------------ |
| Who may call an operation | `auth` on the operation: `public`, `authenticated`, `permission` (optionally behind a plan `featureFlag`), or an `expression` over the actor (`e.hasRole`, `e.hasPermission`, `e.ctx.*`). Resources take `readPermission` / `writePermission` / `deletePermission`; transitions, routes, and menu items take a `permission` |
| How much of the data | The scope a role is granted: `own`, `team`, `department` (decided by a field of the record), `tenant`, or `all` |
| Which field decides a scope | `own`: the `owned` trait (`ownerId`). `team` / `department`: a `scopeMapping` in a row policy, per operation |
| Extra conditions | A row policy `rule`; several rules on the same operation must all hold |
| Tenant isolation | The `tenantScoped` trait, with `security.tenancy.mode` choosing shared tables (`sharedSchema`) or one database per tenant (`databasePerTenant`) |
| Data every tenant shares | The `sharedAcrossTenants` trait (reference data such as countries) |

### What it resolves to

`AppIR.resolved.security` is the answer every generator shares:

- `roles[role].grants[permission]` — the effective scope, with `"*"` expanded and `true` spelled `"all"`. `roleScopeFor(role, action)` returns the scope a role holds for an action, or `undefined` if it may not perform it.
- `rowAccess[entity]` — `tenantIsolation` (`column`, `database`, or `none`), the `tenantField` when isolation is by column, and per row operation (`read`, `create`, `update`, `delete`, `transition`) the `scopeFields` and `rules` that apply.

Three conventions hold for every target:

1. **Tenant isolation is unconditional.** No permission, scope (including `all`), or rule reaches into another tenant.
2. **Scope fields are stamped by the server** from the actor when a record is created. A write DTO carries one only if it picks it by name (to let callers reassign an owner, say); declare the field `readOnly` to rule that out.
3. **The tenant never comes from the client.** `tenantId` is read-only—a write DTO that picks it is rejected—and `includeMeta` leaves it out, so it reaches the wire only where a read DTO picks it by name.

`tests/security.test.ts` derives a row filter from this model alone and runs it against SQLite: an agent sees their own tickets, a lead the team's, an admin all of the tenant's—and nobody another tenant's.

### Access per field

A field can ask for a permission of its own, to be seen or to be set, on top of what the record asks for:

```ts
// Level 2: verbs of the entity, granted to roles like any other
access: { read: ["own", "all"], write: ["own", "all"], triage: true },
fieldAccess: {
  priority:     { write: "triage" },                   // everyone sees it, the desk sets it
  internalNote: { read: "triage", write: "triage" },
},

// Level 1: security.fieldAccess, by permission
fieldAccess: { Ticket: { priority: { write: "ticket.triage" } } },
```

- **It narrows, never widens.** Nobody sets a field they may not see, and a field permission opens no record.
- **It is not by scope.** A field is open or closed for a role in every record alike, so the permission declares no scopes.
- **It holds for what people send.** What a transition writes, from its input or its effects, is guarded by the transition's own permission.
- **Expressions still read everything.** A row rule, a guard, an invariant or a computed field that uses a hidden field can tell something about it. That is the author's to weigh.

The Go target does not fetch a field the caller may not see, so it is missing from lists, pages, forms, nested records, history and export alike. Search passes it over, the list cannot be filtered or sorted by it, and records are not listed under the one a hidden reference points at. In the compact form the editor also rejects a client screen with a field none of the client's roles can see, or a form with one none of them can set. [`tests/field-access.test.ts`](tests/field-access.test.ts) tries each of these ways in.

### What is rejected

| Code | Meaning |
| ---- | ------- |
| `FIELD_ACCESS_SCOPED` | A field asks for a permission that is granted by scope |
| `FIELD_ACCESS_NOT_ALLOWED` | A read permission on a field the record cannot do without: its key, tenant, version, state or display field |
| `FIELD_ACCESS_BLOCKS_CREATE` | A role may create the record but may not set a required field that has no default |
| `FIELD_ACCESS_NO_EFFECT`, `CLIENT_FIELD_FOR_NOBODY` | *(warnings)* No create or update takes the field; a client shows a field none of its roles may see, or set |
| `SCOPE_NOT_ENFORCEABLE` | A role holds a permission limited to `own` / `team` / `department`, but an entity that permission guards has no field deciding that scope for the operation—or the action addresses no record at all |
| `GRANT_SCOPE_NOT_ALLOWED` | A grant uses a scope its permission does not offer (a permission without `scopes` can only be granted whole) |
| `UNKNOWN_PERMISSION`, `UNKNOWN_ROLE` | A reference from an operation, transition, route, grant, or expression points nowhere |
| `PERMISSION_UNUSED`, `PERMISSION_NEVER_GRANTED` | *(warnings)* A permission guards nothing, or no role holds it |
| `SCOPE_FIELD_NOT_AN_IDENTITY`, `ROW_POLICY_CONFLICT`, `ROW_POLICY_NO_EFFECT` | A scope field is not a UUID or reference; two policies map one scope to different fields; a policy does nothing *(warning)* |
| `ENTITY_NOT_TENANT_SCOPED` | *(warning)* In a multi-tenant app an entity is neither `tenantScoped` nor `sharedAcrossTenants` |
| `TENANT_TRAITS_CONFLICT`, `TENANT_FIELD_WITHOUT_TRAIT` | An entity claims both; a row policy tries to introduce or move the tenant field |
| `SHARED_ENTITY_REFERENCES_TENANT_DATA`, `PUBLIC_ACTION_ON_TENANT_DATA`, `TENANT_SCOPED_WITHOUT_TENANCY` | *(warnings)* Shared data points into one tenant's rows; a public action reads tenant data with no actor to take the tenant from; the trait is used in a single-tenant app |
| `DUPLICATE_PLAN_KEY`, `UNKNOWN_FEATURE` | Two plans share a key; a `featureFlag` names a feature no plan offers *(warning)* |
| `UNKNOWN_PLAN_LIMIT`, `PLAN_LIMIT_NOT_ENFORCEABLE`, `PLAN_LIMIT_CONFLICT`, `PLAN_LIMIT_UNUSED` | A plan sets a limit nothing declares; a limit counts rows of an entity that belongs to no tenant, or per month on one that does not record when a row was created; two limits both count users; no plan sets a declared limit *(warning)* |

### Not part of the specification

Users, teams, tenants, and which user holds which role live in the identity layer. The spec refers to them only through the actor (`e.ctx.actorId`, `teamId`, `departmentId`, `tenantId`, `isTenantAdmin`), so `owner_id`, `tenant_id`, and `created_by` are plain UUIDs without foreign keys. A backend needs that layer to exist. The Go target [supplies its own](#identity); whether it should instead be declared in the specification is an open question.

---

## Authoring Example (Excerpt)

```ts
import { defineApp, defineEntity, dto, e, f, op, view } from "./src/index.ts";

const Invoice = defineEntity({
  label: { en: "Invoice", nb: "Faktura" },
  primaryKey: { kind: "uuidv7" },
  traits: ["timestamps", "versioned", "tenantScoped", "owned", "auditable"],
  stateMachine: "InvoiceLifecycle",
  sequences: [{ field: "invoiceNumber", prefix: "INV", padding: 5, resetPeriod: "yearly" }],
  fields: {
    invoiceNumber: f.string({ maxLength: 32, unique: true, readOnly: true, sortable: true }),
    customerId: f.ref("Customer", { required: true, onDelete: "restrict" }),
    status: f.enum("InvoiceStatus", { required: true, default: "draft", readOnly: true }),
    issueDate: f.date({ required: true, sortable: true }),
    dueDate: f.date({ required: true, sortable: true }),
    total: f.money({ defaultCurrency: "NOK", minMinor: 0, readOnly: true, sortable: true }),
  },
  invariants: [
    {
      code: "DUE_DATE_BEFORE_ISSUE",
      rule: e.gte(e.field<string>("dueDate"), e.field<string>("issueDate")),
      targetField: "dueDate",
      message: { en: "Due date cannot be before issue date." },
    },
  ],
});
```

See [src/examples/invoicing/app.ts](src/examples/invoicing/app.ts) for the complete multi-tenant specification covering entities, relations, DTOs, state machine transitions, RBAC/ABAC, idempotent commands, background jobs, cron schedules, webhooks, and semantic views.

An application that is mostly entities with lists, pages and forms can be written with far less: see [the compact form](#the-compact-form) below.

---

## The compact form

A specification in the ordinary format says most things several times. A customer is an entity, then a read DTO and a write DTO, a resource operation, two permissions, a row policy, three views, four routes and a menu item, each naming the others by string. The compact form is a smaller TypeScript type in which everything about an entity stands in one place, and `defineCompactApp` writes the rest out.

It is not a second format. The result is an ordinary `AppSpec`: it goes through the same validator and the same generators, and the IR carries no trace of how it was written.

```ts
import { defineCompactApp, f } from "./src/index.ts";

export default defineCompactApp({
  app: { id: "crm", name: "CRM", version: "1.0.0" },
  tenancy: "sharedSchema",

  entities: {
    Team: {
      label: "Team",
      displayField: "name",
      fields: { name: f.string({ required: true, maxLength: 60 }) },
      access: { read: true, write: true },
      list: ["name"],
      form: ["name"],
    },
    Customer: {
      label: "Customer",
      pluralLabel: "Customers",
      traits: ["owned", "timestamps"],
      displayField: "name",
      fields: {
        name: f.string({ required: true, maxLength: 120, sortable: true, searchable: true }),
        email: f.email({ required: true, unique: true }),
        teamId: f.ref("Team", { readOnly: true }),
      },
      access: { read: ["own", "team", "all"], write: ["own", "all"] },
      scope: { team: "teamId" },
      list: ["name", "email", "teamId"],
      detail: ["email", "teamId", "createdAt"],
      form: ["name", "email"],
    },
  },

  roles: {
    admin: { label: "Administrator", admin: true },
    sales: { label: "Sales", can: { Team: { read: true }, Customer: { read: "team", write: "own" } } },
  },
});
```

`Customer` alone becomes the entity, `CustomerRead` and `CustomerWrite`, the `customers` resource, the permissions `customer.read` and `customer.write`, a row policy that maps the team scope to `teamId`, a list, a page and a form, four routes, and a menu item.

### What follows from what

| Written on the entity | Written out |
|---|---|
| `fields`, `relations`, `traits`, `indexes`, `invariants`, … | The entity, as it stands. With more than one tenant it is `tenantScoped` unless it carries `sharedAcrossTenants`. |
| `lifecycle: { initial, states, transitions }` | State machine `<Entity>Lifecycle`. The status field and its enum (`<Entity>Status`) are derived from the states unless the entity declares the field. `input` on a transition becomes the DTO `<Action><Entity>`. |
| `access: { read, write, delete, <verb> }` | One permission per verb, `<entity>.<verb>`. `read` opens the entity to the API and the screens; without `access` it is data only. `delete` is a verb of its own, never implied by `write`. Any other verb is for a transition to name, or for other verbs to lean on. |
| `access: { write: "Issue.write" }` | No permission of its own: the verb is guarded by the one named, on this entity or another. It is how one permission covers several things (`write: "Team.manage", delete: "Team.manage"`) and how rows that hang on a record follow it (an issue's links are written by whoever may write the issue). A role is granted the verb pointed at, never the one that points. |
| `resource`, `create: false`, `update: false` | The name of the resource and with it the API path, when the plural of the entity does not fit. `update: false` is a join table: rows are added and removed, never changed. |
| `beforeSave`, `afterSave` | Steps the resource runs in the transaction around a save. |
| `fieldAccess: { field: { read, write } }` | The verbs a field asks for beyond the record's own access: [access per field](#access-per-field). |
| `scope: { owner, team, department }` | One row policy mapping scopes to fields, covering transitions when there is a lifecycle. |
| `rules: [{ on, rule }]` | One row policy per rule. |
| `list`, `filters`, `sort`, `empty` | The list view, its route (`/customers`) and a menu item. It can be searched when the entity has searchable fields. The first column opens the record. |
| `detail`, `subtitle`, `summary`, `related` | The record's page. `{ section: "…" }` in the list starts a new section. A related list is read through a DTO `<Entity>Detail` that carries it. Without a page, a row opens the form. |
| `form`, `create: false`, `newLabel` | The form and its routes. `create: false` makes a form that only changes records. |
| trait `versioned` / `archivable` / `auditable` | Optimistic locking in the write DTO and the form / archive and restore / history, with a history section on the page. |

Fields are shown and edited by their type (an enum as a badge and a select, a reference as a link and a lookup, long text across the full width); any entry can be given in the long form of the ordinary format instead of a name, `{ field: "notes", span: "full" }`, to say otherwise.

Three things are deliberate:

- **Names are derived, access is not.** A permission gets its name from the entity and the verb, but which role holds it, and with what reach, is always written under `roles`. A role without an entry can do nothing. A reach is checked against the scopes the verb is declared with.
- **Tenants are kept apart by default.** Sharing rows between tenants has to be asked for, per entity.
- **Nothing is closed off.** Commands, queries, webhooks, jobs, boards, dashboards and anything else the conventions do not cover are written in the ordinary format under `extend` and merged in. A view, DTO, route or operation given there replaces the derived one of the same name.

The words the expansion supplies itself ("Details", "Edit", "New customer", the permission descriptions) are written in every language of the application; English and Norwegian are built in, other languages get the English until they are given.

### Checked while it is typed

In the ordinary format a wrong name is found when the specification is validated. In the compact form the fields, states and verbs of an entity stand next to the lists that name them, so the editor holds them against each other:

```text
list: ["name", "emial"]
               ~~~~~~~
Type '"emial"' is not assignable to type
  '"emial" & MustBeOneOf<"email" | "id" | "ownerId" | "createdAt" | "createdBy" | "updatedAt" | "updatedBy" | "name" | "teamId">'
```

Checked this way: field names in `list`, `detail`, `form`, `filters`, `sort`, `subtitle`, `summary`, `scope` and `lockFields`; relation targets and foreign keys; `f.ref(…)` and `f.enum(…)` names; states in `initial`, `from` and `to`; a transition's `permission`; the verb another verb points at; the entities, verbs and reach in a role's `can` (a verb without a permission of its own cannot be granted); `home` and `menu`; and keys that are not part of the compact form at all. [tests/compact-types.test.ts](tests/compact-types.test.ts) holds one rejected line per kind.

### Reported where it was written

What the editor cannot see, the validator and the generators find in the expanded specification. The expansion records what each part was written from, and a diagnostic is moved back along that record. `path` is what the author wrote; the place in the expanded specification follows on a line of its own:

```text
[ERROR SCOPE_NOT_ENFORCEABLE] roles.sales.can.Customer.read: Role "sales" holds "customer.read" limited to "team", but "Customer" has no field that decides "team" for read.
  expands to: security.roles.sales.grants.customer.read
  hint: Say on "Customer" which field decides it: scope: { team: "<field>" }. Otherwise grant a reach it can decide.
```

The record travels beside the specification and the IR, never in them (`src/core/origins.ts`); a `Diagnostic` carries the original place as `expandedPath`. A specification written by hand is reported exactly as before.

The expansion reports a few problems itself, where there is nothing in the ordinary format to attach them to:

| Code | Meaning |
|---|---|
| `COMPACT_UNKNOWN_ENTITY` | A role is granted access to something that is not an entity, or a verb points at one. |
| `COMPACT_UNKNOWN_VERB` | A role, a transition, a field or another verb names a verb the entity's `access` does not have. |
| `COMPACT_VERB_CYCLE` | A verb points at a verb that leads back to it, so none of them has a permission. |
| `COMPACT_VERB_GRANTED_ELSEWHERE` | A role is granted a verb that has no permission of its own; the hint names the verb to grant instead. |
| `COMPACT_ACCESS_WITHOUT_READ` | An entity declares access but no `read`. |
| `COMPACT_SCREEN_WITHOUT_ACCESS` | An entity has a list, page or form but no access, so nobody could be let in. |
| `COMPACT_FORM_WITHOUT_WRITE` | An entity has a form but no `write` verb. |
| `COMPACT_TRANSITION_WITHOUT_PERMISSION` | A transition names no permission and the entity has no `write` verb to fall back on. |
| `COMPACT_UNKNOWN_MENU_ITEM`, `COMPACT_UNKNOWN_HOME` | The menu or the start page names neither an entity with a list nor a route. |

### The helpdesk, written both ways

[src/examples/helpdesk/compact.ts](src/examples/helpdesk/compact.ts) is the helpdesk of [app.ts](src/examples/helpdesk/app.ts) in the compact form: 221 lines against 466.

| | Result |
|---|---|
| SQLite schema | Same tables, columns, constraints and indexes. One column stands elsewhere: a status derived from the lifecycle comes after the declared fields. |
| API | The same 21 actions on the same addresses with the same input and output. |
| Permissions | The same for every action but three: by hand, `team.manage` covers creating, changing and deleting a team; here there are `team.write` and `team.delete`. |
| Roles and rows | The same grants for lead, agent and viewer, and the same resolved row access for every entity. |
| Pages | The same views and routes. The list of teams has a search box, and the columns of a related list sort where their fields allow it. |
| Go application | Built without diagnostics, and the whole end-to-end suite passes against it. |

The end-to-end tests in [tests/go-app.test.ts](tests/go-app.test.ts) run twice, once per way of writing it: two applications, each built, started on its own database, seeded through its own pages and used as each kind of user. `npm run demo:helpdesk -- --compact` starts the one generated from the compact file.

### Three open-source applications, written both ways

[Plane](src/examples/plane/compact.ts), [Cal.com](src/examples/calcom/compact.ts) and [Ghost](src/examples/ghost/compact.ts) are each written in the compact form next to their `app.ts`. [tests/compact-oss.test.ts](tests/compact-oss.test.ts) holds the two against each other, and [tests/oss-examples.test.ts](tests/oss-examples.test.ts) asks the same of both, including Plane built, started and used as an administrator, a member, a guest and a second workspace.

| | Plane | Cal.com | Ghost |
|---|---|---|---|
| Lines, `app.ts` → `compact.ts` | 1 481 → 1 096 (−26 %) | 1 504 → 1 215 (−19 %) | 1 710 → 1 360 (−20 %) |
| …the model itself: enums, structs and the entities' own data | 585 | 550 | 638 |
| …said about the entities (access, rules, lifecycle, screens) | 312 | 268 | 379 |
| …roles, menu and settings | 55 | 40 | 79 |
| …under `extend` | 141 | 354 | 261 |
| Derived DTOs / operations / views | 51 of 55 / 23 of 26 / 45 of 45 | 39 of 48 / 17 of 22 / 40 of 41 | 51 of 56 / 25 of 31 / 46 of 47 |
| Share of the expanded specification that follows by convention | 56 % | 45 % | 51 % |
| …that is the entities, enums and structs as written | 33 % | 33 % | 32 % |
| …that is written under `extend` | 7 % | 18 % | 13 % |

The two forms give the same tables, columns, constraints and indexes; the same actions on the same addresses with the same input and output, each behind the same permission; the same grants per role and the same resolved row access; the same lifecycles; the same routes and menu; and the same diagnostics from the validator and from every target.

What differs is small and on purpose:

- **Names.** A permission is named after its entity (`issueView.read` for `view.read`, `intakeIssue.triage` for `intake.triage`), and so are a lifecycle (`IntakeIssueLifecycle`), and its status enum. The descriptions of permissions are the derived ones unless one is given.
- **The status column** comes after the declared fields, and its values stand in the order of the states.
- **Pages.** The first column of a related list opens the record it shows. A URL or an email address takes half the width of a form. The Edit button is hidden where the state makes the record read-only.

What the numbers say:

- **About half of each file is the domain itself**: fields, relations, indexes and invariants. No form of writing makes that shorter, and none should.
- **Everything mechanical is gone**: every DTO of an entity, every resource, every permission, row policy and state machine, every list, page, form and route follows from an entity. The helper the hand-written files lean on is not needed.
- **`extend` holds the product.** For Plane that is an export, a public query and the change stream. For Cal.com it is the booking page and everything behind it (finding a slot, booking, cancelling by link, the payment webhook): 29 % of the file. This is the part a convention cannot know, and it reads the same in both forms.
- **The saving is smaller than for the helpdesk** (53 %) because these `app.ts` files already used a helper for the screens, in calls that `list`, `detail` and `form` replace nearly line for line. What went away beyond that is every section about DTOs, permissions, grants, row policies and state machines.

Writing them changed the compact form in four places, all from the same observation: real applications guard several things with one permission, and guard a child with its parent's. Hence a verb that points at another verb, `update: false` for join tables, a name for the resource, and save steps on the entity. It also found one fault in a convention: a list whose first column was a reference linked to the referenced record, which left no way in to the record itself.

### What it does not do

- Only what follows the conventions gets shorter. The helpdesk is nearly all conventional. In Plane, Cal.com and Ghost about half of the expanded specification follows by convention; a third is the domain model, and the commands, hooks, jobs, webhooks and public pages stand under `extend` as they would in the ordinary format.
- The type checker does not look inside expressions: a field named in `e.field("…")` is checked by the validator, not the editor.
- A related list is embedded in the record's read DTO. A target that serves that DTO over the API must apply the related entity's row rules to it; the Go target does, by reading the list through the related entity's own list action.
- Norwegian "Ny" or "Nytt" depends on the noun, so the derived button reads "Opprett …" until `newLabel` says otherwise.
- The format's own gaps are untouched: identity and roles per membership are as missing here as below.

---

## Roadmap

Done so far: the DSL core, cross-layer validation, the resolved model (including access control and tenancy), SQLite and OpenAPI generators, the CLI, a first full-stack target (Go, server-rendered) with an end-to-end tested example, and the [compact form](#the-compact-form) for writing a specification with less.

Building a running application from the format, and then writing [three existing applications](#three-open-source-applications-in-the-format) in it, showed where it is underspecified. The first point came up every time:

- **Identity is outside the spec.** The target had to invent users, tenants, role assignments, and the link from a user to "their team". Two targets would invent them differently. A specification cannot reference a user, give one a profile, or scope a role to a project or team.
- **External ports are declared but cannot be reached.** A hook names its port with a free-text hint (`portName`), and nothing in the specification calls an operation of `async.externalPorts`.
- **A limit counts users or rows, and no more.** Storage used, API calls made, or rows matching a condition cannot be limited by a plan.
- **Actions on a record are implied, not declared.** A view can offer a transition or navigation, but archive, restore, and delete exist only as resource flags; the target offers them wherever the user is allowed.
- **Conditional form fields assume client-side script.** Without it, the condition is not applied.

1. **Spec evolution & diffing**
   - Compare two `schema.snapshot.json` files to generate safe migrations (the snapshot is dialect-neutral and already emitted for this purpose).
   - Compare two `AppIR` documents to detect breaking API changes.
2. **More target generators** (consuming `AppIR` only):
   - Grow the Go target: custom commands, effect pipelines, jobs and the outbox, board and dashboard views, the JSON API, migrations
   - `generator-go-klar` (Go + `klar-go` backend resources, state machines, jobs, outbox)
   - `generator-elm-klar` (Elm + `Klar.*` views, `Klar.Entity` codecs, `Klar.Api` clients)
   - `generator-react-ts` / `generator-rust-axum` (proving true multi-language portability)
   - Contract tests derived from the OpenAPI document.
3. **Refine the DSL core**
   - Tighten compile-time cross-reference generics in `defineApp` (DTO `pick`/`omit`, view fields, `e.field(...)` paths). The compact form already checks names within an entity and across entities; expressions are checked by the validator only.
   - Grow the compact form where the conventions are clear: a command per transition group, a board from a lifecycle, dashboards. Rewrite the invoicing example in it as well.
   - Expand the Effect IR (`logic.ts`) with query projections, loops/batch mutations, and typed error recovery if needed.
   - JSON Schema export for `AppIR`, so generators written in Go, Rust, or Python can deserialize and validate `app.ir.json` directly.
4. **Access control beyond the schema**
   - Decide where users, teams, tenants, and role assignments live (see [Not part of the specification](#not-part-of-the-specification)): a user that can be referenced and extended, and roles held per membership of a record.
   - Rules that follow a relation and then look through a list; access per field that depends on the record.
   - Row scopes for commands and other actions that address no single record.
5. **Logic the three applications needed**
   - A step that takes a transition; an initial state chosen by a condition.
   - Jobs due at a time read from a record; arithmetic on dates and durations.
   - Steps over a set of records; many-to-many relations with an order, usable in forms, views, and rules.
6. **More databases**
   - PostgreSQL as a second dialect of the same relational model.
