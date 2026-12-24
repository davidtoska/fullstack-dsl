# Level 2: entities

At level 2 you describe entities: what they hold, how they change, who may do what with them, and how they are shown. Everything about an entity stands in one place. The rest follows by convention: the data transfer objects, the API, the permissions, the pages, the routes and the menu.

- [Growing an application](#growing-an-application): a tutorial
- [What follows from what](#what-follows-from-what)
- [Reference](#reference)
- [Checked while you type](#checked-while-you-type)
- [Where problems are reported](#where-problems-are-reported)
- [What it does not do](#what-it-does-not-do)

## Growing an application

We make a small tool for a workshop: machines, and the repairs they need. `fullstack-dsl init workshop --level 2` writes a project to work in ([installing](../README.md#start)). Replace its `app.ts` with each step below, and run `npm run check` after it.

### 1. One entity

```ts complete
import { defineCompactApp, f } from "fullstack-dsl-toolkit";

export default defineCompactApp({
  app: { id: "workshop", name: "Workshop", version: "0.1.0" },
  tenancy: "single",
  entities: {
    Machine: {
      label: "Machine",
      pluralLabel: "Machines",
      fields: {
        name: f.string({ label: "Name", required: true, maxLength: 80, searchable: true, sortable: true }),
        boughtOn: f.date({ label: "Bought on", sortable: true }),
      },
      access: { read: true, write: true },
      screens: "auto",
    },
  },
  roles: {
    admin: { label: "Administrator", admin: true },
    mechanic: { label: "Mechanic", can: { Machine: { read: true, write: true } } },
  },
});
```

Four things are always there: what the application is called (`app`), how organisations are kept apart (`tenancy`, here a single one), the entities, and the roles.

`access` says what *can* be done with a machine. `roles` says who may do it. A role is given nothing that is not written there. `screens: "auto"` makes a list, a page and a form from the fields.

### 2. A second entity, and the way between them

A repair is of a machine. The reference goes on the repair, and the machine gets a relation back, so its page can list its repairs.

```ts complete
import { defineCompactApp, defineEnum, f } from "fullstack-dsl-toolkit";

export default defineCompactApp({
  app: { id: "workshop", name: "Workshop", version: "0.1.0" },
  tenancy: "single",
  enums: {
    Urgency: defineEnum([
      { value: "whenever", label: "Whenever" },
      { value: "today", label: "Today", tone: "danger" },
    ]),
  },
  entities: {
    Repair: {
      label: "Repair",
      pluralLabel: "Repairs",
      traits: ["owned", "timestamps"],
      fields: {
        title: f.string({ label: "What is wrong", required: true, maxLength: 140, searchable: true }),
        machineId: f.ref("Machine", { label: "Machine", required: true, filterable: true }),
        urgency: f.enum("Urgency", { label: "Urgency", required: true, default: "whenever", filterable: true }),
        notes: f.text({ label: "Notes", maxLength: 5000 }),
      },
      access: { read: ["own", "all"], write: ["own", "all"], delete: true },
      list: ["title", "machineId", "urgency", "createdAt"],
      filters: ["urgency", "machineId"],
      sort: { field: "createdAt", direction: "desc" },
      detail: ["machineId", "urgency", { section: "More" }, "notes", "createdAt"],
      form: ["title", "machineId", "urgency", "notes"],
    },
    Machine: {
      label: "Machine",
      pluralLabel: "Machines",
      fields: {
        name: f.string({ label: "Name", required: true, maxLength: 80, searchable: true, sortable: true }),
        boughtOn: f.date({ label: "Bought on", sortable: true }),
      },
      relations: { repairs: { kind: "hasMany", target: "Repair", foreignKey: "machineId" } },
      access: { read: true, write: true },
      screens: "auto",
      related: [{ relation: "repairs", columns: ["title", "urgency"] }],
    },
  },
  roles: {
    admin: { label: "Administrator", admin: true },
    mechanic: { label: "Mechanic", can: { Machine: { read: true, write: true }, Repair: { read: "all", write: "own" } } },
    operator: { label: "Operator", can: { Machine: { read: true }, Repair: { read: "own", write: "own" } } },
  },
});
```

The screens of `Repair` are written out, because we want them in a certain order. The access has scopes now: an operator sees and changes only their own repairs, a mechanic sees all of them. The trait `owned` is what makes a repair somebody's: it adds the field `ownerId`, which is set to whoever makes the record.

A choice from a fixed set is an enum. It gets a name under `enums`, and the field refers to it.

### 3. A lifecycle

A repair is reported, then worked on, then done. States and the moves between them make a lifecycle. It adds the field `status`, and a button on the page for each move.

```ts complete
import { defineCompactApp, defineEnum, e, f } from "fullstack-dsl-toolkit";

export default defineCompactApp({
  app: { id: "workshop", name: "Workshop", version: "0.1.0" },
  tenancy: { mode: "sharedSchema", allowSelfServiceSignup: true },
  enums: {
    Urgency: defineEnum([
      { value: "whenever", label: "Whenever" },
      { value: "today", label: "Today", tone: "danger" },
    ]),
  },
  entities: {
    Repair: {
      label: "Repair",
      pluralLabel: "Repairs",
      traits: ["owned", "timestamps", "versioned", "auditable"],
      fields: {
        title: f.string({ label: "What is wrong", required: true, maxLength: 140, searchable: true }),
        machineId: f.ref("Machine", { label: "Machine", required: true, filterable: true }),
        urgency: f.enum("Urgency", { label: "Urgency", required: true, default: "whenever", filterable: true }),
        cost: f.money({ label: "Cost", defaultCurrency: "EUR", minMinor: 0 }),
        solution: f.text({ label: "What was done", maxLength: 5000, readOnly: true }),
        startOn: f.date({ label: "Start on" }),
        finishBy: f.date({ label: "Finish by" }),
      },
      invariants: [
        {
          code: "FINISH_AFTER_START",
          rule: e.or(e.isNull(e.field("startOn")), e.isNull(e.field("finishBy")), e.gte(e.field("finishBy"), e.field("startOn"))),
          message: "It cannot finish before it starts.",
          targetField: "finishBy",
        },
      ],
      lifecycle: {
        initial: "reported",
        states: {
          reported: { label: "Reported", tone: "warning" },
          ongoing: { label: "Being repaired", tone: "info", lockFields: ["machineId"] },
          done: { label: "Done", tone: "success", readOnlyRecord: true },
        },
        transitions: {
          begin: { label: "Begin", from: "reported", to: "ongoing", permission: "work" },
          finish: {
            label: "Finish",
            from: "ongoing",
            to: "done",
            permission: "work",
            input: { solution: f.text({ label: "What was done", required: true, maxLength: 5000 }) },
            effects: [{ kind: "setFields", target: "self", values: { solution: e.input("solution") } }],
          },
          reopen: { label: "It broke again", from: "done", to: "reported", requireReason: true },
        },
      },
      access: { read: ["own", "all"], write: ["own", "all"], work: true, budget: true },
      fieldAccess: { cost: { read: "budget", write: "budget" } },
      list: ["title", "status", "machineId", "urgency"],
      filters: ["status", "urgency", "machineId"],
      detail: ["machineId", "urgency", "cost", "startOn", "finishBy", "solution"],
      form: ["title", "machineId", "urgency", "cost", "startOn", "finishBy"],
    },
    Machine: {
      label: "Machine",
      pluralLabel: "Machines",
      fields: { name: f.string({ label: "Name", required: true, maxLength: 80, searchable: true, sortable: true }) },
      relations: { repairs: { kind: "hasMany", target: "Repair", foreignKey: "machineId" } },
      access: { read: true, write: true },
      screens: "auto",
      related: [{ relation: "repairs", columns: ["title", "status"] }],
    },
  },
  roles: {
    admin: { label: "Administrator", admin: true },
    mechanic: {
      label: "Mechanic",
      can: { Machine: { read: true, write: true }, Repair: { read: "all", write: "all", work: true, budget: true } },
    },
    operator: { label: "Operator", can: { Machine: { read: true }, Repair: { read: "own", write: "own" } } },
  },
});
```

What is new:

- **Verbs of your own.** `work` guards two transitions, and `budget` guards a field. An operator has neither: they can report a repair but not begin it, and they do not see what it costs.
- **`input` and `effects`.** Finishing asks what was done, and writes it to the record.
- **`invariants`** must hold for every record, however it is saved. Conditions are built with `e`, never written as functions ([why](architecture.md#principles)). The rule says itself that an empty date is fine, since comparing with one gives neither yes nor no.
- **`versioned`** keeps two people from overwriting each other, and **`auditable`** gives the page a history.
- **`sharedSchema`** gives each organisation a workspace of its own. Nothing else had to change in the specification. A database with records in it cannot follow, neither to this nor to `owned`: [start with an empty one](production.md#upgrading).

### 4. Where to go from there

- All [kinds of fields and traits](fields.md).
- [Two applications on the same server](systems.md), such as one for the office and one for customers.
- [Putting it into production](production.md).
- A larger example: [the helpdesk](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/helpdesk/compact.ts), in some 220 lines.

## What follows from what

| Written on the entity | Written out |
|---|---|
| `fields`, `relations`, `traits`, `indexes`, `invariants`, … | The entity, as it stands. With more than one tenant it is `tenantScoped` unless it carries `sharedAcrossTenants`. |
| `lifecycle: { initial, states, transitions }` | State machine `<Entity>Lifecycle`. The status field and its enum (`<Entity>Status`) are derived from the states unless the entity declares the field. `input` on a transition becomes the DTO `<Action><Entity>`. |
| `access: { read, write, delete, <verb> }` | One permission per verb, `<entity>.<verb>`. `read` opens the entity to the API and the screens; without `access` it is data only. `delete` is a verb of its own, never implied by `write`. Any other verb is for a transition to name, or for other verbs to lean on. |
| `access: { write: "Issue.write" }` | No permission of its own: the verb is guarded by the one named, on this entity or another. It is how one permission covers several things (`write: "Team.manage", delete: "Team.manage"`) and how rows that hang on a record follow it (an issue's links are written by whoever may write the issue). A role is granted the verb pointed at, never the one that points. |
| `resource`, `create: false`, `update: false` | The name of the resource and with it the API path, when the plural of the entity does not fit. `update: false` is a join table: rows are added and removed, never changed. |
| `beforeSave`, `afterSave` | Steps the resource runs in the transaction around a save. |
| `fieldAccess: { field: { read, write } }` | The verbs a field asks for beyond the record's own access: [access per field](security.md#access-per-field). |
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

A list, a page and a form are only made for an entity with `access.read`, and a form only with `access.write`. A state that is reached and never left is final; you need not say `terminal`.

## Reference

### The application

| Property | |
| --- | --- |
| `app` | Required: `{ id, name, version }`, and `description` |
| `tenancy` | Required: `"single"`, `"sharedSchema"` or `"databasePerTenant"`, or the long form `{ mode, allowSelfServiceSignup, limits, plans }`. The Go target takes the first two. See [security.md](security.md) |
| `entities` | Required |
| `roles` | Required: `{ label, description, admin, can, grants }` by name. `admin: true` may do everything within the tenant. `can` gives verbs by entity. `grants` gives permissions declared under `extend` |
| `i18n` | `{ defaultLocale, supportedLocales, fallbackLocale, defaultCurrency, defaultTimezone }`. By default English only. The generated Go application is written in the default language |
| `enums` | `defineEnum([{ value, label, tone, description }])` by name |
| `structs` | `defineStruct({ field: f.… })` by name |
| `auth` | How people sign in. By default a session cookie that lasts twelve hours |
| `security` | `passwordPolicy`, `audit` and `defaultRateLimit`: [settings](security.md#settings) |
| `screens` | `"auto"` or `"written"` (the default), for entities that do not say |
| `home` | The entity whose list is the start page, or a route from `extend`. By default the first with a list |
| `menu` | Entities, routes, and groups `{ label, items }`, whose label is shown before its items. By default every entity with a list, in the order written |
| `ui` | `enableCommandPalette`, `enableNotifications`, `enableThemeSwitch`, `enableLocaleSwitch`: for targets that have them. The Go target has none of them |
| `extend` | Parts written at level 1: [below](#extend) |

### An entity

| Property | |
| --- | --- |
| `label` | Required. What one is called |
| `pluralLabel` | What several are called: the heading of the list, and the menu |
| `description` | |
| `fields` | Required. See [fields.md](fields.md) |
| `traits` | Ready-made abilities: [traits](fields.md#traits) |
| `displayField` | The field a record is known by: its heading, and what stands for it in lists and dropdowns. By default `name`, `title` or `subject`, then the first column that is a line of text, then the first required one. It cannot be secret or `writeOnly` |
| `primaryKey` | By default a UUID: `{ kind: "uuidv7" }`. Also `{ kind: "autoincrement" }`, `{ kind: "natural", field }` and `{ kind: "composite", fields }`. In `"sharedSchema"` a key people choose is unique within the tenant. A `natural` key is chosen once: it cannot be changed when the record exists, since its history and what refers to it are filed under it |
| `relations` | [Relations](fields.md#relations) by name |
| `indexes` | `{ fields, unique, where, name }`. Several fields that must be unique together: `{ fields: ["roomId", "startsAt"], unique: true }` |
| `fullText` | `{ name, fields }`: a full-text index |
| `invariants` | `{ code, rule, message, targetField }`: what holds for every record |
| `sequences` | `{ field, prefix, padding, resetPeriod }`: numbers such as `INV-2026-0001`. **The Go target does not hand them out yet**, and [says so](diagnostics.md#the-go-target); the field stays empty |
| `lifecycle` | States and transitions: [below](#a-lifecycle) |
| `access` | Verbs: [below](#access) |
| `fieldAccess` | [Verbs that a single field asks for](security.md#access-per-field) |
| `scope` | `{ owner, team, department }`: the fields that decide the scopes |
| `rules` | `{ on, rule }`: conditions on the record itself. `on` lists `read`, `create`, `update`, `delete`, `transition` |
| `resource` | The name in the API. By default the plural of the entity's name |
| `create`, `update` | `false` when records are never made, or never changed, by hand |
| `beforeSave`, `afterSave` | [Steps](level-1.md#steps) around a save. The Go target does not run them, and says so |
| `sort` | `{ field, direction }`: how the list is ordered |
| `screens` | `"auto"` makes the screens that are not written |
| `path` | The address of the list. By default the resource's name. The other pages stand below it, `/shop` gives `/shop/new` and `/shop/:id`. The Go target has addresses of its own and refuses `/` for an entity with a form |
| `list` | Columns, by field. Also puts the entity in the menu |
| `filters` | Fields to filter the list by: enums, booleans and references |
| `empty` | `{ title, description }`: shown when the list is empty |
| `detail` | Fields on the record's page. `{ section: "…" }` starts a new section |
| `subtitle`, `summary` | A line under the heading, and fields shown large at the top |
| `related` | `{ relation, columns, title }`: lists of related records |
| `form` | Fields of the form, with sections as in `detail` |
| `newLabel` | The text of the button that opens an empty form |
| `menu` | `false` keeps the entity out of the menu |

An entry in `list`, `detail` or `form` can be written out to say more than the name of a field:

- A column: `{ field, label, presentation, sortable, align, pinned, hiddenByDefault, linkToRoute }`.
- A field on the page: `{ field, label, presentation, visibleWhen }`.
- A field in the form: `{ field, label, presentation, span, visibleWhen, disabledWhen, lookupOperation, lookupLabelField }`. `span` is `"half"` or `"full"`.

`presentation` is one of those listed [at level 1](level-1.md#presentation).

### A lifecycle

| Property | |
| --- | --- |
| `initial` | The state a new record has |
| `states` | By name, in the order they are shown: `{ label, description, tone, lockFields, readOnlyRecord, terminal }` |
| `transitions` | By name: see below |
| `field` | The field that holds the state. By default `status`, which is made for you. One you declare yourself is an enum of the states. Either way only the transitions change it: it is read-only, and begins as `initial` |

| Of a transition | |
| --- | --- |
| `label`, `from`, `to` | Required. `from` is one state or a list |
| `permission` | A verb of the entity's `access`. By default `write` |
| `guard`, `guardMessage` | A condition that must hold, and what is said when it does not |
| `input` | Fields that are asked for. An effect reads them with `e.input("…")` |
| `inputDto` | Instead of `input`: a DTO given under `extend` |
| `effects` | [Steps](level-1.md#steps) taken together with the move. The Go target runs `setFields` on the record itself, and `assert` |
| `requireReason` | Asks for a reason, which goes in the history |
| `confirm` | A text to confirm first |
| `tone` | The colour of the button: `neutral`, `info`, `success`, `warning` or `danger` |

### Access

A verb in `access` is one of these:

| Written | Means |
| --- | --- |
| `true` | A role either has it or not |
| `["own", "all"]` | A role is given one of the scopes: `own`, `team`, `department`, `tenant`, `all` |
| `"Issue.write"` | Whoever may do that may do this. It is granted there, not here |
| `{ scopes, description, sensitive, requireDualApproval }` | The long form |

`read`, `write` and `delete` have a meaning of their own; any other name is yours. `own` compares with `ownerId`, from the trait `owned`. `team` and `department` need a field, named under `scope`.

### `extend`

What the conventions do not cover is written as at [level 1](level-1.md) and merged in. A part with the name of one that was derived takes its place.

`dtos`, `operations`, `views`, `routes`, `navigation`, `permissions`, `rowPolicies`, `stateMachines`, `hooks`, `errors`, `async` (with `events`, `jobs`, `schedules`, `emailTemplates` and `externalPorts`).

```ts complete
import { defineCompactApp, e, f, op, view } from "fullstack-dsl-toolkit";

export default defineCompactApp({
  app: { id: "stock", name: "Stock", version: "0.1.0" },
  tenancy: "single",
  entities: {
    Item: {
      label: "Item",
      pluralLabel: "Items",
      fields: {
        name: f.string({ label: "Name", required: true, maxLength: 80, sortable: true }),
        amount: f.int({ label: "Amount", required: true, min: 0, default: 0, sortable: true }),
      },
      access: { read: true, write: true },
      screens: "auto",
    },
  },
  roles: { admin: { label: "Administrator", admin: true } },
  menu: ["Item", "byAmount"],
  extend: {
    // A second list of the same items, with the columns the other way round.
    views: {
      byAmount: view.list({ title: "By amount", source: "items", columns: [{ field: "amount" }, { field: "name" }] }),
    },
    routes: { byAmount: { path: "/by-amount", view: "byAmount", title: "By amount", permission: "item.read" } },
    // The derived operation of the same name, replaced to be sorted differently.
    operations: {
      items: op.resource({
        entity: "Item",
        readPermission: "item.read",
        writePermission: "item.write",
        listDto: "ItemRead",
        detailDto: "ItemRead",
        createDto: "ItemWrite",
        updateDto: "ItemWrite",
        defaultSort: { field: "amount", direction: "asc" },
      }),
    },
    // Another condition on the rows, beside those an entity can hold itself.
    rowPolicies: [{ entity: "Item", operations: ["read"], rule: e.gte(e.field("amount"), e.lit(0)) }],
  },
});
```

`--print spec` shows the derived names that can be replaced.

## Checked while you type

In the ordinary format a wrong name is found when the specification is validated. Here the fields, states and verbs of an entity stand next to the lists that name them, so the editor compares them:

```text
list: ["name", "emial"]
               ~~~~~~~
Type '"emial"' is not assignable to type
  '"emial" & MustBeOneOf<"email" | "id" | "ownerId" | "createdAt" | "createdBy" | "updatedAt" | "updatedBy" | "name" | "teamId">'
```

Checked this way: field names in `list`, `detail`, `form`, `filters`, `sort`, `subtitle`, `summary`, `scope` and `lockFields`; relation targets and foreign keys; `f.ref(…)` and `f.enum(…)` names; states in `initial`, `from` and `to`; a transition's `permission`; the verb another verb points at; the entities, verbs and reach in a role's `can` (a verb without a permission of its own cannot be granted); `home` and `menu`; and keys that are not part of the compact form at all. [tests/compact-types.test.ts](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/compact-types.test.ts) holds one rejected line per kind.

Node runs a specification without looking at its types, so the same mistakes are found again when it is compiled, in plainer words. With `--typecheck` one run reports both, so a mistake may be there twice.

The editor does not look inside expressions: a field named in `e.field("…")` is checked by the validator only.

## Where problems are reported

What the editor cannot see, the validator and the generators find in the expanded specification. The expansion records what each part was written from, and a problem is reported where you wrote it. The place in the expanded specification follows on a line of its own:

```text
[ERROR SCOPE_NOT_ENFORCEABLE] roles.sales.can.Customer.read: Role "sales" holds "customer.read" limited to "team", but "Customer" has no field that decides "team" for read.
  expands to: security.roles.sales.grants.customer.read
  hint: Say on "Customer" which field decides it: scope: { team: "<field>" }. Otherwise grant a reach it can decide.
```

The record travels beside the specification, never in it ([`examples/toolkit/core/origins.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/toolkit/core/origins.ts)); in JSON the original place is `expandedPath`. Every code is explained in [diagnostics.md](diagnostics.md).

## What it does not do

- It only shortens what follows the conventions. Commands, webhooks, jobs, boards and dashboards are written under `extend` as they would be at level 1. [comparisons.md](comparisons.md) says how much that is in three real applications.
- `screens: "auto"` makes no related lists, and leaves out fields the Go target has no form control for unless they are required.
- **Overlapping periods cannot be refused.** A booking of the same room at the same start is stopped by a unique index, `indexes: [{ fields: ["roomId", "startsAt"], unique: true }]`. One that begins ten minutes later is not, and no rule can look at other rows of the same entity.
- A record cannot refer to a person, other than through `ownerId`, `createdBy` and `updatedBy`. Nothing can be assigned to a colleague.
- A related list is embedded in what is read of the record. A target that serves it must apply the related entity's own access to it. The Go target does.
- In Norwegian, "Ny" or "Nytt" depends on the noun, so the derived button reads "Opprett …" until `newLabel` says otherwise.
