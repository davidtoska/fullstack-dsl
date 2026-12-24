# The Go target

`--targets go` turns a specification into an application you can start: sign-in, workspaces (tenants), members and roles, lists, detail pages, forms, state transitions, and an audit trail.

Any specification can be generated and started by hand. This needs Go 1.26 or later:

```bash
npx fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --targets go --out generated
cd generated/app && go run .
```

This repository also has a demo with people and data in it:

```bash
npm run demo:helpdesk                      # http://127.0.0.1:8080, English
npm run demo:helpdesk -- --locale nb       # Norwegian
npm run demo:helpdesk -- --addr 127.0.0.1:9000 --reset
```

The demo generates `generated/helpdesk/app/`, builds it with `go build`, starts it, and fills it with two workspaces through its own pages. Who can sign in, and with what, is in [`examples/apps/helpdesk/demo-data.json`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/helpdesk/demo-data.json).

## What is generated

```text
generated/helpdesk/app/
├── *.go, go.mod, go.sum          # the runtime: identical for every application
├── README.md, Dockerfile         # settings, commands and deployment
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

## What it enforces

| | |
| --- | --- |
| **Tenant isolation** | Every statement on a `tenantScoped` entity is bound to the signed-in user's tenant, whatever their role. References are checked against the tenant too, and the schema's composite foreign keys refuse what would slip through. |
| **Scopes** | `own` / `team` / `department` grants become `owner_id = me`, `team_id = my team`, ... A record outside one's scope is *not found*, not *forbidden*: its existence is not revealed. |
| **Who owns a record** | Owner, team, tenant, and `created_by` are stamped from the signed-in user. A request cannot supply them, nor any other field the write DTO does not accept. |
| **State machines** | A transition runs as one `UPDATE` bound to the source state, the guard, and the actor's row access, with its `setFields` effects and an audit entry in the same transaction. `lockFields` and `readOnlyRecord` are honoured by the edit form and the server. |
| **Optimistic locking** | The edit form carries the version of a `versioned` entity, and for others a digest of what it showed (a secret changed by someone else is not part of it); saving over someone else's change is refused with the typed values kept. |
| **Only changes are saved** | A form field that comes back as it was shown is left as it is, also when the form shows less than there is: seconds, or a reference the person may not choose. It is not checked again either, so a value from before a rule was made does not stop the rest. An emptied field is cleared, except one that is secret or `writeOnly`: what is stored there is never sent, so an empty control means that it stays. |
| **Validation** | Types, lengths, ranges, enums, and references are checked on input. Whole numbers and amounts in minor units go up to 9007199254740991, which every JSON reader holds exactly. The database's constraints are the backstop, and their failures come back as messages on the right field. |
| **Plan limits** | A limit says what it counts. The members page refuses the user beyond the plan's seats, and a new row of a limited entity is refused once the workspace has used what its plan allows, in all or this month. Counted inside the write transaction. |
| **Sign-in** | Passwords as PBKDF2-HMAC-SHA256 (600 000 iterations); sessions as random tokens stored only as a SHA-256 digest, in an `HttpOnly`, `SameSite` cookie; guesses held back per account and address and per address; setting a password anew ends the other sessions; cross-site form posts rejected (`http.CrossOriginProtection`). |

## The JSON API

The application answers the operations of the specification over HTTP, beside its pages and by the same rules: scopes, row filters, state machines, plan limits, and the audit trail are the same code. In a system there is one API for all clients. `openapi.json` in the generated directory describes exactly what is served; `contract/openapi.json` from the `openapi` target describes the whole specification, whoever implements it.

```bash
curl -c jar -H 'Content-Type: application/json' -d '{"email":"...","password":"..."}' http://127.0.0.1:8080/api/session
curl -b jar 'http://127.0.0.1:8080/api/tickets?status=open&sort=-updatedAt&limit=20'
```

- **Signing in** is `POST /api/session`. It sets the same session cookie as the pages use, and answers with the user, their roles, and their permissions. `GET` says who is signed in, `DELETE` signs out.
- **`PUT` replaces.** A property that is left out goes back to its default, or to null. A `secret` or `writeOnly` one keeps its value, since nobody was told it; send `null` to empty it. Send back what was read, with the changes. A `versioned` record must come with the `version` last read; a stale one is a 409 with the record as it is now in `current`.
- **Everything in the write DTO can be written** by whoever may write the record, also what a given client does not show on its form, unless the specification says otherwise with [access per field](security.md#access-per-field). A field the caller may not see is absent from answers (`null` would say it has no value) and refused as a filter or an order; a value for one they may not set is answered 422 with the code `field_forbidden`. Sending back an unchanged value they can see is fine, whatever the rules for new values, and a field they leave out keeps its value. The contract marks such fields with `x-read-permission` and `x-write-permission`; `GET /api/session` lists what the caller holds.
- **Decimals** are text with all their decimals, `"5.00"`, in answers and in the history.
- **Lists** are walked with `cursor`, which stays right while records come and go. Archived records are not listed. A parameter that does not exist is refused, since a misspelt filter would otherwise answer with everything. A search text, `q`, has at most 200 characters.
- **Nested records** are those the caller may see: a list holds only them, and a single one is null when it is out of reach.
- **A change to a record the caller may not read** afterwards answers 204, without the record.
- **Failures** are RFC 9457 problem documents. `code` is stable; `errors` names every rejected field.
- **A client on another origin** must be let in: `./app -api-origins https://app.example.com`. The session cookie is `SameSite`, so that origin has to be on the same site as the server.

## Identity

Users, tenants, and role assignments are not part of the specification, so the target supplies them: `sys_tenants`, `sys_users`, `sys_user_roles`, and `sys_sessions`, emitted by the SQLite schema builder when asked (`identityTables: true`). An email address belongs to one user, and a user to one tenant. If the specification has an entity that every `team` scope refers to, a user's team is a reference to it.

Whoever creates a workspace gets the role marked `isAdmin` and adds everyone else under *Members*. Where the specification does not allow self-service sign-up (or is single-tenant), the first visitor of a fresh installation creates the one workspace, and the page disappears. That visitor is asked for a setup code, which is in the log, unless they are on the machine itself and nothing points to a proxy. Where sign-up is open no code is asked for.

Everyone changes their own password under *Your account*. An administrator can give a member a temporary one, which has to be replaced at the next sign-in, and sees sign-ins and changes to members in the *Security log*. `app reset-password EMAIL` lets a locked-out administrator back in.

## What it does not do yet

The target reports what it leaves out instead of approximating it. Read the warnings of `--check --targets go` as a list of what you must see to in another way:

| Diagnostic | Meaning |
| ---------- | ------- |
| `GO_TENANCY_NOT_SUPPORTED` *(error)* | `databasePerTenant`. All tenants share one SQLite file |
| `GO_NO_ADMIN_CLIENT` *(error)* | In a system, no client admits a role marked `isAdmin` |
| `GO_CLIENT_NAME` *(error)* | In a system, a client's name gives no usable address, or the same one as another |
| `GO_NO_ADMIN_ROLE` *(error)* | No role is marked `isAdmin`, so nobody could ever sign in |
| `GO_ROUTE_RESERVED` *(error)* | A route uses `/login`, `/logout`, `/signup`, `/settings`, `/static`, `/api`, `/healthz`, `/readyz`, or `/_` |
| `GO_ROUTE_CONFLICT` *(error)* | Two addresses the router cannot choose between, such as `/teams/:id/edit` and `/teams/tickets/:id`, or `:id` twice in one |
| `GO_PATTERN_NOT_SUPPORTED` *(error)* | A `pattern` with something Go's regular expressions lack: looking ahead or back, or referring back to a group |
| `GO_SEQUENCE_NOT_SUPPORTED` | Numbers from `sequences`. The field stays empty; if it is required and has no default, this is an error |
| `GO_PLAN_NOT_SUPPORTED` *(info)* | Plans after the first. Nothing in the application moves a workspace to them |
| `GO_SEARCH_NOT_SUPPORTED` | `searchable` on other than text |
| `GO_API_NOT_SERVED` | An operation the JSON API cannot perform: commands, queries, streams, uploads, webhooks, CSV import, or creating a record that requires a field it cannot carry. The address answers 501 |
| `GO_API_FIELD_NOT_SERVED` | A DTO property the JSON API leaves out: computed, struct, list, JSON and file fields, and records nested over a many-to-many relation or in themselves |
| `GO_API_PATH_TAKEN` | An operation whose address is that of a page, or one of the application's own, under `/api/session` and `/api/workspace/members` |
| `GO_VIEW_NOT_SUPPORTED` | Board, dashboard, and custom views; only list, detail, and form views are rendered |
| `GO_SECTION_NOT_SUPPORTED` | Detail sections other than fields, related lists, and history |
| `GO_FIELD_NOT_SUPPORTED` | Struct, list, JSON, and file fields have no column or form control. A transition cannot ask for them, nor for a reference or an amount of money |
| `GO_ENTITY_NOT_SUPPORTED` | An entity with a composite primary key; it has no address |
| `GO_EFFECT_NOT_EXECUTED` | Transition effects other than `setFields` on the record and `assert`: events, jobs, email, notifications. Also every `beforeSave` / `afterSave` step of a resource |
| `GO_EXPRESSION_NOT_SUPPORTED` | An expression SQLite cannot evaluate: regular expressions, `old`/`new`, `all(...)`, aggregates over a many-to-many relation, values of records loaded in a step, and what a transition cannot ask for. **A condition is treated as false**: a guard or access rule that cannot be evaluated denies. A value a transition assigns is not written at all, and the field keeps what it had |
| `GO_ACTION_NOT_SUPPORTED`, `GO_CONDITION_NOT_APPLIED`, `GO_FILTER_NOT_SUPPORTED` | Row and bulk actions; conditional form fields (needs script); filters on other than enums, booleans, and references |
| `GO_SECURITY_SETTING_NOT_ENFORCED` | A security setting the application does not carry out: a second factor, how long the audit log is kept, or approval by two people |
| `GO_AUTH_SCHEME_NOT_SUPPORTED`, `GO_PUBLIC_ROUTE_NOT_SUPPORTED` | Browsers sign in with a session cookie; every page requires signing in |

**A form lists at most 500 records to choose from** for a reference, by name, and says so when there are more. The one that is stored is always among them. The API takes any record the caller may refer to.

What it does evaluate: a path through to-one relations (`project.guestViewAllFeatures`) becomes a scalar subquery, and `exists` / `count` / `sum` / `min` / `max` over a one-to-many relation a correlated one. With shared tables every such subquery is held to the row's tenant.

**Not there at all:** custom commands and queries, jobs, schedules, webhooks, rate limits on single operations (`defaultRateLimit` is applied to each signed-in user), email (so no invitations, and no password reset by the user alone), and changing a workspace's plan.

A database made by an earlier version is brought to the new `schema.sql` when the application starts, after a backup and in one transaction. What would lose or invent data is refused with a list of what to decide, and `migrate -rename` and `migrate -allow-data-loss` are the ways through. [production.md](production.md) has the details, with settings, deployment, health checks and backup.

## How it is tested

[`tests/go-app.test.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/go-app.test.ts) generates the helpdesk, builds it, starts it on a fresh database, loads the demo data through its pages, and then uses it over HTTP as an administrator, a team lead, two agents, a viewer, and the administrator of a second workspace. It asserts what each of them sees and is refused: scopes, the confidentiality rule, tenant isolation, forged requests, the ticket lifecycle, optimistic locking, validation, money, search, archiving, sign-in, throttling, member management, and the plan's seat limit. Finally it opens the database file and checks that no row sits in the wrong tenant and no password or session token is stored. The invoicing example and a single-tenant variant are built and started as well.
