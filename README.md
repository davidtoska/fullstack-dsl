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
   - **Authoring layer**: Ergonomic TypeScript builders with strict type inference (`src/core/`, `src/schema/`).
   - **Compiler frontend**: Cross-layer semantic validation + deterministic, content-hashed JSON IR (`src/compiler/`).
   - **Target generators**: Pluggable `TargetGenerator` modules that consume only `AppIR` and emit virtual files (`database`, `backend`, `frontend`, `contract`, `docs`).

---

## Project Layout

```text
fullstack-dsl/
├── package.json
├── tsconfig.json
├── tsconfig.build.json
├── src/
│   ├── index.ts                  # Public API barrel
│   ├── core/
│   │   ├── locale.ts             # LocalizedText (`en`, `nb`, ...) & I18nConfig
│   │   ├── diagnostics.ts        # Structured compiler errors/warnings
│   │   ├── types.ts              # Semantic domain types (`t.*`, `f.*`) + TS type inference
│   │   └── expr.ts               # Typed, JSON-serializable Expression AST (`e.*`)
│   ├── schema/
│   │   ├── entity.ts             # Entities, traits, relations, indexes, FTS, invariants, sequences
│   │   ├── dto.ts                # Projected & standalone DTO definitions
│   │   ├── logic.ts              # State machines, transactional effect pipelines, custom hooks
│   │   ├── security.ts           # Auth schemes, tenancy, RBAC, row policies, audit/PII rules
│   │   ├── api.ts                # Queries, commands, resources, streams, uploads, webhooks
│   │   ├── async.ts              # Domain events, outbox, durable jobs, schedules, external ports
│   │   ├── view.ts               # Semantic UI views, routes, navigation, actions, reactivity
│   │   └── app.ts                # Root `AppSpec` & `defineApp(...)`
│   ├── compiler/
│   │   ├── validate.ts           # Cross-layer semantic validator
│   │   ├── ir.ts                 # Canonical versioned JSON IR + SHA-256 content hash
│   │   └── generator.ts          # `TargetGenerator` plugin contract & collision checker
│   └── examples/
│       └── invoicing/
│           ├── app.ts            # Full multi-tenant B2B invoicing SaaS reference spec
│           └── verify.ts         # Compiles the spec and runs an example IR manifest generator
└── tests/
    └── dsl.test.ts               # Validation, IR determinism, expression AST, generator tests
```

---

## Quick Start

Requires **Node.js 22.18+ / 24+** (native TypeScript execution) and npm.

```bash
npm install
npm run check       # Runs TypeScript typecheck + test suite + invoicing example
```

Individual commands:

```bash
npm run typecheck   # Strict tsc --noEmit (exactOptionalPropertyTypes, noUncheckedIndexedAccess)
npm test            # Run node:test suite
npm run example     # Validate & compile the invoicing SaaS example to canonical IR
npm run build       # Emit dist/ + .d.ts declarations
```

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

---

## Suggested Next Steps / Roadmap

1. **Refine the DSL core**:
   - Tighten compile-time cross-reference generics in `defineApp` (e.g., strongly typing entity names inside `f.ref(...)`, relation targets, DTO `pick`/`omit`, and `e.field(...)` paths).
   - Expand the Effect IR (`logic.ts`) with query projections, loops/batch mutations, and typed error recovery if needed.
   - Add JSON Schema export for `AppIR` so non-TypeScript generators (written in Go, Rust, Python, etc.) can deserialize and validate `app.ir.json` directly.
2. **Build first target generators** (in separate packages consuming `AppIR`):
   - `generator-sql` (SQLite / PostgreSQL migrations + diffable schema snapshots)
   - `generator-openapi` (OpenAPI 3.1 + JSON Schema contract tests)
   - `generator-go-klar` (Go + `klar-go` backend resources, state machines, jobs, outbox)
   - `generator-elm-klar` (Elm + `Klar.*` views, `Klar.Entity` codecs, `Klar.Api` clients)
   - `generator-react-ts` / `generator-rust-axum` (proving true multi-language portability)
3. **Add spec evolution & diffing**:
   - Compare two `AppIR` snapshots to automatically generate safe database migrations and detect breaking API changes.
