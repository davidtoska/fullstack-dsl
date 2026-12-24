# Access and tenants

- [At level 2 and 3](#at-level-2-and-3)
- [At level 1](#at-level-1)
- [What it resolves to](#what-it-resolves-to)
- [Access per field](#access-per-field)
- [Settings](#settings)
- [Plans and limits](#plans-and-limits)
- [Not part of the specification](#not-part-of-the-specification)

Both are part of the specification, and both are checked for being *enforceable*, a spec that only names things that exist can still describe access nobody can decide.

## At level 2 and 3

Four questions decide whether somebody may do something. Each has one place in the specification.

| Question | Where |
| --- | --- |
| Is it the right organisation? | `tenancy` (at level 3 `tenants`). With shared tables every entity belongs to a tenant, unless it carries the trait `sharedAcrossTenants`. Nothing reaches into another tenant; what is shared belongs to them all, and whoever may write it, such as the administrator of any workspace, changes it for every one |
| Does the role hold the verb? | `access` on the entity names the verbs, `can` on the role gives them |
| For which records? | The scope that is given: `own`, `team`, `department`, `tenant` or `all` |
| Is there a condition on the record? | `rules`: every rule for the operation must hold, whoever asks |

```ts complete
import { defineCompactApp, e, f } from "fullstack-dsl-toolkit";

export default defineCompactApp({
  app: { id: "cases", name: "Cases", version: "0.1.0" },
  tenancy: "sharedSchema",
  entities: {
    Team: {
      label: "Team",
      pluralLabel: "Teams",
      fields: { name: f.string({ label: "Name", required: true, maxLength: 80 }) },
      access: { read: true, manage: true, write: "Team.manage", delete: "Team.manage" },
      screens: "auto",
    },
    Case: {
      label: "Case",
      pluralLabel: "Cases",
      traits: ["owned", "timestamps"],
      fields: {
        title: f.string({ label: "Title", required: true, maxLength: 140 }),
        teamId: f.ref("Team", { label: "Team", required: true }),
        confidential: f.bool({ label: "Confidential", required: true, default: false }),
        assessment: f.text({ label: "Assessment" }),
      },
      access: { read: ["own", "team", "all"], write: ["own", "team", "all"], delete: true, assess: true },
      scope: { team: "teamId" },
      rules: [
        {
          on: ["read", "update", "delete"],
          rule: e.or(e.eq(e.field("confidential"), e.lit(false)), e.eq(e.field("ownerId"), e.ctx.actorId), e.ctx.isTenantAdmin),
        },
      ],
      fieldAccess: { assessment: { read: "assess", write: "assess" } },
      screens: "auto",
    },
  },
  roles: {
    admin: { label: "Administrator", admin: true },
    lead: { label: "Team lead", can: { Team: { read: true }, Case: { read: "team", write: "team", assess: true } } },
    caseworker: { label: "Caseworker", can: { Team: { read: true }, Case: { read: "own", write: "own" } } },
  },
});
```

- A lead sees the cases of their team. A confidential one is seen by its owner and the administrator only.
- A caseworker sees their own cases, and never the assessment.
- Writing and deleting teams both follow `manage`, which only the administrator has.
- What someone may not see is *not found*. It is not said to be forbidden, since that would tell that it exists.

## At level 1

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
| Data every tenant shares | The `sharedAcrossTenants` trait (reference data such as countries). A permission to write it is a permission to change it for every tenant |

## What it resolves to

`AppIR.resolved.security` is the answer every generator shares:

- `roles[role].grants[permission]`: the effective scope, with `"*"` expanded and `true` spelled `"all"`. `roleScopeFor(role, action)` returns the scope a role holds for an action, or `undefined` if it may not perform it.
- `rowAccess[entity]`: `tenantIsolation` (`column`, `database`, or `none`), the `tenantField` when isolation is by column, and per row operation (`read`, `create`, `update`, `delete`, `transition`) the `scopeFields` and `rules` that apply.

Three conventions hold for every target:

1. **Tenant isolation is unconditional.** No permission, scope (including `all`), or rule reaches into another tenant.
2. **Scope fields are stamped by the server** from the actor when a record is created. A write DTO carries one only if it picks it by name (to let callers reassign an owner, say); declare the field `readOnly` to rule that out.
3. **The tenant never comes from the client.** `tenantId` is read-only, a write DTO that picks it is rejected, and `includeMeta` leaves it out, so it reaches the wire only where a read DTO picks it by name.

`tests/security.test.ts` derives a row filter from this model alone and runs it against SQLite: an agent sees their own tickets, a lead the team's, an admin all of the tenant's, and nobody another tenant's.

## Access per field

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

The Go target does not fetch a field the caller may not see, so it is missing from lists, pages, forms, nested records, history and export alike. Search passes it over, the list cannot be filtered or sorted by it, and records are not listed under the one a hidden reference points at. In the compact form the editor also rejects a client screen with a field none of the client's roles can see, or a form with one none of them can set. [`tests/field-access.test.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/field-access.test.ts) tries each of these ways in.



## Settings

`security` takes the same three settings at every level:

| Setting | |
| --- | --- |
| `passwordPolicy` | `{ minLength, requireMfa }`. By default twelve characters |
| `audit` | `{ enabled, immutableLog, retentionDays, redactPrivacyLevels }`. With `immutableLog` the database refuses to change the log. The history of a record that workspaces share shows everyone what changed, but who did it and why only to their own workspace |
| `defaultRateLimit` | `{ requestsPerMinute, burst }`, for each signed-in user |

The Go target does not carry out `requireMfa`, `retentionDays`, or `requireDualApproval` on a verb. It says so with [`GO_SECURITY_SETTING_NOT_ENFORCED`](diagnostics.md#the-go-target).

## Plans and limits

With shared tables, a plan says how much a workspace may use. With a single tenant neither `limits` nor `plans` has any effect, and that is reported. `limits` says what is counted:

- `{ counts: "users" }`: people who can sign in.
- `{ counts: "rows", entity: "Ticket" }`: rows in all, or with `per: "month"`, those made this month.

A plan is `{ key, label, features, limits }`. A limit it leaves out is unlimited. A new workspace gets the first plan, and so does one that has none when the database is [upgraded](production.md#upgrading). In the Go target nobody can change it afterwards.

## Not part of the specification

Users, teams, tenants, and which user holds which role live in the identity layer. The spec refers to them only through the actor (`e.ctx.actorId`, `teamId`, `departmentId`, `tenantId`, `isTenantAdmin`), so `owner_id`, `tenant_id`, and `created_by` are plain UUIDs without foreign keys. A backend needs that layer to exist. The Go target [supplies its own](go-target.md#identity); whether it should instead be declared in the specification is an open question.
