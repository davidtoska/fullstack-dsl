# Architecture

For whoever works on the library, writes a generator, or wants to know why things are as they are.

- [Principles](#principles)
- [From a specification to files](#from-a-specification-to-files)
- [The IR](#the-ir)
- [HTTP conventions](#http-conventions)
- [SQL conventions](#sql-conventions)
- [Using it from a program](#using-it-from-a-program)
- [Adding a generator](#adding-a-generator)
- [Versions](#versions)
- [Project layout](#project-layout)
- [Where it is going](#where-it-is-going)

## Principles

1. **Specify *what*, never *how*.**
   A specification never mentions SQL dialects, HTTP frameworks, HTML/CSS, Elm, Go, React, or Rust. Every concept is semantic (`Money`, `Ref`, `StateMachine`, `RowPolicy`, `ListView`, `FormView`, `Outbox`, `Idempotency`).
2. **No JavaScript closures in business logic.**
   Closures like `(row) => row.total > 0` cannot be reliably translated to SQL `WHERE`/`CHECK` clauses, Go handlers, Elm client validators, or Rust services. Instead, all predicates, guards, computed fields, and UI visibility conditions are authored with a **statically typed, JSON-serializable Expression AST** (`e.and(...)`, `e.gte(...)`, `e.ctx.actorId`).
3. **Explicit DTO boundaries.**
   Persistence entities and wire DTOs are separate. Projected DTOs (`dto.fromEntity`) enforce compile- and validation-time guarantees, including failing compilation if a `read` DTO accidentally exposes a `writeOnly` or `privacy: "secret"` field.
4. **Production primitives are first-class.**
   Multi-tenancy, optimistic concurrency (`versioned` + 3-way conflict resolution), idempotency keys, gap-free sequences, audit trails, row-level access scopes (`own`/`team`/`department`/`tenant`/`all`), ABAC rules, transactional outbox, durable retryable jobs, cron schedules, file uploads, and HMAC-verified webhooks are built into the core schema.
5. **Typed escape hatches for bespoke code.**
   Real production systems always have 5–10% custom logic (PDF layout, payment SDKs, custom visualizations). `defineHook(...)`, `externalPorts`, and `view.custom(...)` define strict typed contracts at the boundary so generated code delegates cleanly to handwritten modules (`mode: "scaffoldOnce"`).
6. **The core is types.**
   `fullstack-dsl` says what a specification, an IR and a generator *are*, and has no code. What builds, checks and generates is an implementation of those types: `examples/toolkit` is one, and nothing prevents another.
7. **Two-stage architecture (`Authoring DSL → Canonical IR → Target Generators`).**
   - **Authoring layer**: Ergonomic TypeScript builders with strict type inference (`core/` and `dsl/`), on [three levels](../README.md#which-level).
   - **Compiler frontend**: Cross-layer semantic validation + deterministic, content-hashed JSON IR (`compiler/`).
   - **Target generators**: Pluggable `TargetGenerator` modules that consume only `AppIR` and emit virtual files (`database`, `backend`, `frontend`, `contract`, `docs`).
8. **Implications are decided once, in the compiler.**
   A terse spec implies a lot: `traits: ["timestamps"]` implies columns, a projected DTO implies a wire shape, one `op.resource(...)` implies a family of endpoints. Those answers live in `AppIR.resolved`, so the SQL schema, the OpenAPI contract, and every future backend or client generator describe the *same* `createdAt`, the same required fields, and the same routes, instead of each re-deriving them slightly differently.

## From a specification to files

```text
level 3  defineFeatureApp   ->  level 2  defineCompactApp  ->  level 1  defineApp
                                                                   |
                                          compileToIR: validated, resolved, hashed
                                                                   |
                              ir   sqlite   openapi   go   elm   react   your own generator
```

- **Each level compiles to the one below.** Dependencies only point down. A level is a function of the specification to a lower one, with a record of what each part was written from.
- **Problems climb back up.** The compiler only knows level 1. A diagnostic found there is moved to where the author wrote the thing, level by level (`examples/toolkit/core/origins.ts`).
- **The shape is checked first.** Every `define…` function holds what it is given against a table of properties (`examples/toolkit/core/shape.ts`, and a `shapes.ts` for each level). Types do not protect a JavaScript caller, and Node does not look at them. The tables are held against the TypeScript types by `tests/shape-types.test.ts`.
- **Nothing throws.** A specification that is wrong gives diagnostics. Only an unknown builder, such as `f.number`, stops the module itself.

### What is checked

After the shape, `validateApp` checks what the parts say about each other:

- **Expressions**: every `e.field(...)`, `e.input(...)`, `e.param(...)`, and pipeline binding is resolved against what is actually in scope at that point, with "did you mean" suggestions.
- **Entities**: defaults match their type, foreign keys are references, `setNull` targets are nullable, fields do not shadow trait fields.
- **State machines**: states and the status enum agree, no duplicate transitions, dead-end and unreachable states are flagged.
- **DTOs**: no read-only fields in write DTOs, no include cycles, `version` only on versioned entities.
- **Operations**: DTO directions match their role, resources only enable features their entity supports, no two actions share a route.
- **Pipelines**: created records receive their required fields, immutable fields are not reassigned.
- **Views**: fields exist in the DTO the view is bound to, routes have the parameters they are navigated with, forms collect every required field.
- **Security**: grants, scopes, row policies, and tenancy are [enforceable](security.md).

These rules were found by mutation: every name, number, and literal of the five example applications was changed, one at a time, into something that cannot be right, and each change that brought no diagnostic was looked at. [`tests/mutation.test.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/mutation.test.ts) keeps the part about names: every string in the helpdesk and invoicing examples that could be a name is misspelled in turn, and a misspelling that passes must be listed there with the reason (an address, an environment variable, a name being given rather than used).

### What is written

```text
generated/invoicing/
├── ir/app.ir.json                          # canonical IR, for generators in any language
├── database/sqlite/schema.sql              # SQLite DDL
├── database/sqlite/schema.snapshot.json    # dialect-neutral relational model (diffable)
└── contract/openapi.json                   # OpenAPI 3.1
```

| Target | Contents |
| --- | --- |
| `ir` | The canonical `AppIR` document. In a system, one for each client |
| `sqlite` | Tables, constraints, indexes, full-text search with FTS5, an append-only audit log |
| `openapi` | Every resolved action as an HTTP operation, with JSON Schemas for all DTOs |
| `go` | [A complete application](go-target.md), with its own schema and contract |

Generating is repeatable: a second run reports every file as unchanged, and the same files come out whether the generators get the `AppIR` object or one read back from JSON.

## The IR

`compileToIR(spec)` returns `{ ok, ir, warnings }`, and `ir` is `{ irVersion: "0.3.0", contentHash, spec, resolved }`:

- `spec` is the normalized specification at level 1, with the keys of every object sorted.
- `resolved` spells out what the spec implies:
  - **`entities`**: every stored field in canonical order: primary key, declared fields, then the fields each trait adds (`version`, `createdAt`, `archivedAt`, ...), each tagged with its origin.
  - **`structs`**: value objects with their fields in declared order.
  - **`dtos`**: the wire shape of each DTO: which fields, from where, whether required, whether nullable. A read DTO always serializes every property (absent values are `null`); a write DTO requires only fields that are required *and* have no default.
  - **`actions`**: every callable operation. One `op.resource` becomes `list`, `get`, `create`, `update`, `archive`, `restore`, one action per state-machine transition, `history`, CSV export/import, each with its auth rule, input/output shape, error codes, HTTP binding, and what it does to rows (`rowOperation`).
  - **`security`**: the effective grants of every role (wildcards expanded) and, per entity, how its rows are isolated per tenant and which field decides each row scope.
  - **`order`**: the order roles and limits were written in, since sorting `spec` loses it.

## HTTP conventions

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

## SQL conventions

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

## Using it from a program

```ts complete
import { compileToIR, defineCompactApp, f, formatDiagnostics, parseIR, runGenerators, writeGeneratedFiles } from "fullstack-dsl-toolkit";
import { goGenerator, irGenerator, openApiGenerator, sqliteGenerator } from "fullstack-dsl-toolkit/generators";

const app = defineCompactApp({
  app: { id: "todo", name: "To do", version: "0.1.0" },
  tenancy: "single",
  entities: {
    Item: { label: "Item", pluralLabel: "Items", fields: { title: f.string({ label: "Title", required: true }) }, access: { read: true, write: true }, screens: "auto" },
  },
  roles: { admin: { label: "Administrator", admin: true } },
});

export function generate(outDir: string): void {
  const compiled = compileToIR(app);
  if (!compiled.ok) throw new Error(formatDiagnostics(compiled.diagnostics));
  const targets = [irGenerator, sqliteGenerator, openApiGenerator, goGenerator];
  const bundle = runGenerators(compiled.ir, targets.map((generator) => ({ generator })));
  if (bundle.diagnostics.some((diagnostic) => diagnostic.severity === "error")) throw new Error(formatDiagnostics(bundle.diagnostics));
  const written = writeGeneratedFiles(bundle.files, outDir, { targets: bundle.targets });
  console.log(`${written.written.length} files written, ${written.stale.length} left over from before`);
}

/** An IR that was stored, or came from elsewhere: its version and its hash are checked. */
export const read = (json: string) => parseIR(json);
```

A system goes through `compileSystem` and `runSystemGenerators` in the same way, and gives one IR for each client.

**What is on disk.** `writeGeneratedFiles` writes `.fullstack-dsl.json`, a list of the files it made with their hashes. That is how it knows which files are left over, and which somebody has edited. Commit it with the rest. With `prune: true`, or `--prune`, leftovers that nobody has edited are deleted. A file in the mode `scaffoldOnce` is written once and is yours after that.

## Adding a generator

A generator is an object that takes the IR and gives files. It writes nothing itself, and reads nothing but the IR:

```ts complete
import type { TargetGenerator } from "fullstack-dsl";
import { resolveText } from "fullstack-dsl-toolkit";

export const outline: TargetGenerator = {
  id: "outline",
  layer: "docs",
  description: "A list of what the application can do.",
  generate(ir) {
    const { spec, resolved } = ir;
    const lines = resolved.actions.map((action) => `- ${action.id}: ${action.http.method} ${action.http.path}`);
    const content = [`# ${resolveText(spec.app.name, spec.i18n.defaultLocale)}`, "", ...lines, ""].join("\n");
    return { files: [{ path: "docs/OUTLINE.md", content, mode: "overwrite" }] };
  },
  // It reads the server alone, so any client's IR gives the same.
  system: "server",
};
```

- Read what a trait, a resource or a role implies from `resolved`. Never work it out again.
- Report what you leave out as a diagnostic, with a `path` in the specification. Do not approximate it in silence.
- The same IR must give the same bytes: no dates, no random names.
- `layer` is `contract`, `database`, `backend`, `frontend`, `fullstack` or `docs`.
- `system` is `"server"`, or a function that takes a compiled system. Without it the generator takes single applications only.
- `fullstack-dsl-toolkit/internals` has the parts the library itself is made of: naming, resolving, expanding a level. They are useful in a generator, but may change in any version.
- Hand it to `runGenerators`, or name its module on the command line: `npx fullstack-dsl app.ts --generators ./outline.ts --targets outline`.
- The type is all it needs from `fullstack-dsl`. A generator in another language reads the JSON that the `ir` target writes.

## Versions

There are three, and they move for different reasons:

- **The package** (`package.json`). [CHANGELOG.md](../CHANGELOG.md) says what changed, breaking changes first. Before 1.0 a minor version may break things.
- **The IR** (`IR_VERSION`). It is raised when a document written before could be read wrongly after: something removed, renamed, given another meaning, or newly relied on. A new optional member does not raise it. A generator reads exactly its own version, and an older document is refused. Compile the specification again.
- **The JSON of the command line** (`version: 1`). It is raised when a member goes away or changes meaning.

Diagnostic codes are part of what is promised. Their texts are not.

Two specifications with the same `contentHash` give the same files.

## Project layout

```text
src/                          # The package fullstack-dsl. Types only, in the same folders as the toolkit
├── index.ts                  # All of them
├── core/, dsl/, compiler/    # A specification at each level; the IR, what is resolved, a compiled system, a generator
examples/
├── package.json              # The package fullstack-dsl-toolkit
├── toolkit/                  # An implementation of the types
│   ├── index.ts              # What the package exports: the DSL and the compiler
│   ├── internals.ts          # The same and the parts it is made of, without a promise to keep them
│   ├── cli.ts                # The command line
│   ├── cli/                  # Its parts: loading a module and generators, type checking, `init`, failures as diagnostics
│   ├── core/
│   │   ├── types.ts          # Fields, `t` and `f`
│   │   ├── expr.ts           # Expressions, `e`
│   │   ├── locale.ts         # Texts in several languages
│   │   ├── naming.ts         # snake, kebab, camel and Pascal case, plurals, "did you mean"
│   │   ├── diagnostics.ts    # How what is reported is written
│   │   ├── origins.ts        # Where each part of an expanded specification was written
│   │   ├── shape.ts          # Holds a value against a table of its properties
│   │   └── shapes.ts         # Those tables, for what all levels share
│   ├── dsl/                  # The three levels, each compiled to the one below: see dsl/README.md
│   │   ├── level-3-features/ # `features/` is the catalogue; `customize.ts` changes a feature
│   │   ├── level-2-compact/  # `expand.ts` holds the conventions; `auto.ts` makes screens from fields
│   │   └── level-1-spec/     # The full format, one file for each section
│   └── compiler/
│       ├── resolve.ts        # What a specification implies: trait fields, wire shapes, actions, addresses
│       ├── scope.ts, value-types.ts  # What an expression can read, and what it gives
│       ├── validate*.ts      # References, semantics, access, values, names and texts
│       ├── ir.ts, system.ts  # `compileToIR` and `parseIR`; `compileSystem`
│       ├── generator.ts      # Running generators, and the one called `ir`
│       └── emit.ts           # Writing to disk, the manifest, leftovers
├── generators/               # They read the IR only
│   ├── sql/                  # `schema.ts`: the tables, whatever the database. `dialect.ts`: SQLite. `decimals.ts`: what a calculation is rounded to, there and in Go
│   ├── openapi/
│   ├── go/
│   │   ├── index.ts          # The files of the application, and its README
│   │   ├── build.ts          # The IR as the model the runtime reads, and one template per view
│   │   ├── api.ts            # Which operations the JSON API serves
│   │   ├── exprsql.ts        # Expressions as SQL
│   │   ├── patterns.ts, routes.ts  # What Go's regular expressions and router refuse
│   │   ├── messages.ts       # The application's own texts, in en and nb
│   │   └── runtime/          # Go code copied into every application as it is
│   ├── client/               # What a client in the browser is, whatever it is written in: `plan.ts`; its texts and its styles
│   ├── elm/                  # The plan as an Elm value, and the Elm code that shows it in `runtime/`
│   └── react/                # The same in TypeScript
└── apps/                     # crm (level 3), helpdesk (levels 1 and 2), support (a system), invoicing, plane, calcom, ghost
scripts/                      # Building the packages, running the tests in groups
tests/                        # One file for each subject; `suites/` and `go/` are shared parts
```

In the Go runtime, `main.go` puts the server together; `config.go` reads the settings; `auth.go`, `identity.go` and `guard.go` are signing in, members, and holding guesses back; `pages.go` and `forms.go` are the pages; `api.go` is the JSON API; `records.go` is every read and write of a record, for both; `db.go` and `migrate.go` are the database.

The tests that hold the levels in place:

- `levels.test.ts`: `src` is types only, dependencies only point down, and problems climb back up.
- `shape*.test.ts`, `malformed.test.ts`: specifications that are wrong in every way we could think of, none of which may throw.
- `compact-types`, `system-types`, `type-messages`: the lines the editor must reject, and what it then says.
- `mutation.test.ts`: every name in two examples misspelled in turn. Each must be noticed.
- `go-*.test.ts`, `oss-*.test.ts`: applications built, started and used over HTTP.
- `clients.test.ts`, `go-clients.test.ts`: the Elm and React clients compile, and the Go server answers all they ask for.
- `docs.test.ts`: the examples in these pages, their links, and that everything is described.

## Where it is going

Building a running application from the format, and then writing [three existing applications](comparisons.md#three-open-source-applications) in it, showed where it is underspecified. The first point came up every time:

- **Identity is outside the spec.** The target had to invent users, tenants, role assignments, and the link from a user to "their team". Two targets would invent them differently. A specification cannot reference a user, give one a profile, or scope a role to a project or team.
- **External ports are declared but cannot be reached.** A hook names its port with a free-text hint (`portName`), and nothing in the specification calls an operation of `async.externalPorts`.
- **A limit counts users or rows, and no more.** Storage used, API calls made, or rows matching a condition cannot be limited by a plan.
- **Actions on a record are implied, not declared.** A view can offer a transition or navigation, but archive, restore, and delete exist only as resource flags; the target offers them wherever the user is allowed.
- **Conditional form fields assume client-side script.** Without it, the condition is not applied.

1. **Spec evolution & diffing**
   - Compare two `schema.snapshot.json` files before anything is generated. The generated Go application already compares and migrates its own database when it starts.
   - Compare two `AppIR` documents to detect breaking API changes.
2. **More target generators** (consuming `AppIR` only):
   - Grow the Go target: a user that can be referred to, custom commands, effect pipelines, jobs and the outbox, board and dashboard views
   - `generator-go-klar` (Go + `klar-go` backend resources, state machines, jobs, outbox)
   - `generator-elm-klar` (Elm + `Klar.*` views, `Klar.Entity` codecs, `Klar.Api` clients)
   - Grow the Elm and React clients: related lists, history, amounts of money in forms
   - `generator-rust-axum`
   - Contract tests derived from the OpenAPI document.
3. **Refine the DSL core**
   - Tighten compile-time cross-reference generics in `defineApp` (DTO `pick`/`omit`, view fields, `e.field(...)` paths). The compact form already checks names within an entity and across entities; expressions are checked by the validator only.
   - Grow the compact form where the conventions are clear: a command per transition group, a board from a lifecycle, dashboards. Rewrite the invoicing example in it as well.
   - Expand the Effect IR (`logic.ts`) with query projections, loops/batch mutations, and typed error recovery if needed.
   - JSON Schema export for `AppIR`, so generators written in Go, Rust, or Python can deserialize and validate `app.ir.json` directly.
4. **Access control beyond the schema**
   - Decide where users, teams, tenants, and role assignments live (see [Not part of the specification](security.md#not-part-of-the-specification)): a user that can be referenced and extended, and roles held per membership of a record.
   - Rules that follow a relation and then look through a list; access per field that depends on the record.
   - Row scopes for commands and other actions that address no single record.
5. **Logic the three applications needed**
   - A step that takes a transition; an initial state chosen by a condition.
   - Jobs due at a time read from a record; arithmetic on dates and durations.
   - Steps over a set of records; many-to-many relations with an order, usable in forms, views, and rules.
6. **More databases**
   - PostgreSQL as a second dialect of the same relational model.
