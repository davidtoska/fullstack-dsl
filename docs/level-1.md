# Level 1: the full format

At level 1 everything is written out: what is stored, what is sent, what can be done, who may do it, and what is shown. Levels 2 and 3 expand to this. You need it when something has no shorter form, and then mostly under [`extend`](level-2.md#extend). Writing a whole application here is about twice the work of level 2.

- [A complete application](#a-complete-application)
- [The sections](#the-sections)
- [Entities](#entities)
- [DTOs](#dtos)
- [Operations](#operations)
- [Steps](#steps)
- [Events, jobs and the outside world](#events-jobs-and-the-outside-world)
- [Views, routes and the menu](#views-routes-and-the-menu)
- [Larger examples](#larger-examples)

## A complete application

One entity, written out in full:

```ts complete
import { defineApp, defineEntity, dto, e, f, op, view } from "fullstack-dsl-toolkit";

export default defineApp({
  app: { id: "bookings", name: "Bookings", version: "0.1.0" },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  entities: {
    Booking: defineEntity({
      label: "Booking",
      pluralLabel: "Bookings",
      primaryKey: { kind: "uuidv7" },
      traits: ["owned", "timestamps", "versioned"],
      displayField: "title",
      fields: {
        title: f.string({ label: "Title", required: true, maxLength: 140, searchable: true, sortable: true }),
        startsAt: f.datetime({ label: "From", required: true, sortable: true }),
        endsAt: f.datetime({ label: "To", required: true }),
      },
      invariants: [
        { code: "END_AFTER_START", rule: e.gt(e.field("endsAt"), e.field("startsAt")), targetField: "endsAt", message: "It must end after it starts." },
      ],
    }),
  },
  dtos: {
    BookingRead: dto.fromEntity({ sourceEntity: "Booking", direction: "read", includeMeta: ["id", "version", "ownerId", "timestamps"] }),
    BookingWrite: dto.fromEntity({ sourceEntity: "Booking", direction: "write", requireVersion: true }),
  },
  operations: {
    bookings: op.resource({
      entity: "Booking",
      readPermission: "booking.read",
      writePermission: "booking.write",
      listDto: "BookingRead",
      detailDto: "BookingRead",
      createDto: "BookingWrite",
      updateDto: "BookingWrite",
    }),
  },
  security: {
    authSchemes: [{ kind: "sessionCookie", ttlMinutes: 720, sameSite: "lax" }],
    tenancy: { mode: "single" },
    permissions: {
      "booking.read": { description: "See bookings", scopes: ["own", "all"] },
      "booking.write": { description: "Make and change bookings", scopes: ["own", "all"] },
    },
    roles: {
      admin: { label: "Administrator", isAdmin: true, grants: { "*": "all" } },
      member: { label: "Member", grants: { "booking.read": "all", "booking.write": "own" } },
    },
  },
  ui: {
    defaultRoute: "bookings",
    navigation: [{ items: [{ label: "Bookings", route: "bookings", permission: "booking.read" }] }],
    routes: {
      bookings: { path: "/bookings", view: "bookingList", permission: "booking.read" },
      newBooking: { path: "/bookings/new", view: "bookingForm", permission: "booking.write" },
      booking: { path: "/bookings/:id", view: "bookingDetail", params: { id: f.uuid({ required: true }) }, permission: "booking.read" },
      editBooking: { path: "/bookings/:id/edit", view: "bookingForm", params: { id: f.uuid({ required: true }) }, permission: "booking.write" },
    },
    views: {
      bookingList: view.list({
        title: "Bookings",
        source: "bookings",
        searchable: true,
        columns: [{ field: "title", linkToRoute: "booking" }, { field: "startsAt", sortable: true }, { field: "ownerId" }],
      }),
      bookingDetail: view.detail({
        title: "Booking",
        source: "bookings",
        titleField: "title",
        sections: [{ id: "when", title: "When", kind: "fields", fields: [{ field: "startsAt" }, { field: "endsAt" }] }],
      }),
      bookingForm: view.form({
        title: "Booking",
        submitOperation: "bookings",
        loadOperation: "bookings",
        mode: "createOrEdit",
        sections: [{ fields: [{ field: "title", span: "full" }, { field: "startsAt" }, { field: "endsAt" }] }],
      }),
    },
  },
});
```

`npx fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --print spec` shows any application of level 2 or 3 in this form. It is the quickest way to see how something is written.

## The sections

| Section | Holds | Made with |
| --- | --- | --- |
| `app`, `i18n` | What it is called, and its languages | |
| `enums`, `structs` | Choices, and values of several parts | `defineEnum`, `defineStruct` |
| `entities` | What is stored | `defineEntity` |
| `dtos` | What is sent and received | `dto.fromEntity`, `dto.define` |
| `stateMachines` | [Lifecycles](level-2.md#a-lifecycle), with `entity`, a list of `states` with a `name`, and of `transitions` with an `action` | `defineStateMachine` |
| `hooks` | What is written by hand: `mode` (`pure`, `transactional`, `externalIo`), `input`, `output` | `defineHook` |
| `errors` | Failures with a stable code: `{ code, category, message, retryable }` | |
| `operations` | What can be done | `op.…` |
| `security` | [Access and tenants](security.md#at-level-1) | |
| `async` | Events, jobs, schedules, email templates, external ports | `asyncDsl.…` |
| `ui` | Views, routes and the menu | `view.…` |

The category of an error is `validation`, `conflict`, `unauthorized`, `forbidden`, `notFound`, `rateLimited`, `domainRule` or `unavailable`.

With several clients, `defineServer` takes everything but `ui`, `defineClient` takes that, and `defineSystem` puts them together: [systems.md](systems.md).

## Entities

The same as [an entity at level 2](level-2.md#an-entity), without access and screens, and with two differences. `primaryKey` and `traits` are required. An entity with a lifecycle names it with `stateMachine`, and declares the field that holds the state itself.

## DTOs

A DTO is the form data has on its way in or out. Stored fields never leave by accident: a DTO for reading that would carry a `writeOnly` or secret field is refused.

- `dto.fromEntity({ sourceEntity, direction, … })` takes the fields of an entity. `pick` or `omit` chooses among them. `includeMeta` adds `id`, `version`, `status`, `ownerId`, `position`, `timestamps` or `archived`. `include` nests related records, `rename` changes names, `computed` and `extraFields` add to it, and `requireVersion` guards against overwriting.
- `dto.define({ direction, fields })` is written by hand.

`direction` is `"read"`, `"write"` or `"bidirectional"`.

## Operations

| | |
| --- | --- |
| `op.resource` | List, read, create, change, archive, delete, transitions and history of one entity |
| `op.query` | Reads: `params`, `outputDto`, `cardinality` (`one`, `list`, `paged`), `defaultWhere` |
| `op.command` | Does something in [steps](#steps): `inputDto`, `outputDto`, `idempotent`, `optimisticLock`, `errors`, `invalidates`, `rateLimit` |
| `op.stream` | Tells a client about changes: `topics`, `delivery` (`sse`, `websocket`, `cursorPoll`) |
| `op.upload` | Takes a file: `acceptMimeTypes`, `maxSizeBytes`, `attachToEntity` |
| `op.webhook` | Takes a call from another system: `provider`, `verification`, `eventIdPath`, `inputDto`, `steps` |

A resource has permissions. All the others but the webhook say who may use them with `auth`: `{ kind: "public" }`, `{ kind: "authenticated" }`, `{ kind: "permission", permission }` or `{ kind: "expression", rule }`.

`transport: { http: { method, path } }` changes [the address](architecture.md#http-conventions).

**The Go target serves resources only.** The others are in `contract/openapi.json`, for a server of your own.

## Steps

Commands, jobs, webhooks, transitions and saves do their work in steps, in one transaction:

| `kind` | |
| --- | --- |
| `assert` | Stops unless a condition holds: `condition`, `errorCode`, `message` |
| `load` | Fetches a record and gives it a name: `as`, `entity`, `by` |
| `setFields` | Sets fields of `"self"` or of a loaded record: `target`, `values` |
| `createEntity`, `updateEntity`, `deleteEntity` | Work on other records |
| `emitEvent`, `enqueueJob` | Publish an event, start a job |
| `notify`, `queueEmail`, `queueWebhook` | Tell somebody |
| `audit` | Write to the audit log |
| `callHook` | Call your own code |
| `branch` | Steps for when a condition holds, and for when it does not |

The Go target runs `setFields` on the record itself, and `assert`, both in transitions. It [says so](diagnostics.md#the-go-target) about the rest.

## Events, jobs and the outside world

`asyncDsl.event`, `asyncDsl.job`, `asyncDsl.schedule`, `asyncDsl.emailTemplate` and `asyncDsl.externalPort` declare them. They are checked and are part of the IR. The Go target runs none of them.

## Views, routes and the menu

| | |
| --- | --- |
| `view.list` | `source`, `columns`, `searchable`, `filters`, `primaryAction`, `rowActions`, `bulkActions`, `emptyState` |
| `view.detail` | `source`, `titleField`, `subtitleField`, `stateMachine`, `summaryMetrics`, `sections` (`fields`, `relatedList`, `history`, `comments`, `attachments`, `custom`) |
| `view.form` | `submitOperation`, `loadOperation`, `mode` (`create`, `edit`, `createOrEdit`), `sections` |
| `view.board` | `source`, `stateMachine`, `cardTitleField`: a column for each state |
| `view.dashboard` | `widgets`: `metric`, `lineChart`, `barChart`, `areaChart`, `pieChart`, `recentList` |
| `view.custom` | `componentName`: made by hand |

The Go target makes lists, pages and forms.

A route has `path`, `view`, `params`, `permission` and `title`. The menu, `navigation`, has groups of `{ label, route, icon, permission }`. A button has a `target`: `navigate`, `openView`, `invokeCommand`, `triggerTransition` or `exportCsv`.

### Presentation

`presentation` says what a value *is*, never how it is styled: `auto`, `text`, `multiline`, `markdown`, `number`, `currency`, `percentage`, `badge`, `date`, `datetime`, `relativeTime`, `boolean`, `email`, `link`, `avatar`, `select`, `combobox`, `radio`, `checkbox`, `switch`, `fileUpload`, `entityLink`. Without it, the type of the field decides.

## Larger examples

- [The helpdesk](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/helpdesk/app.ts), which the Go demo runs.
- [Invoicing](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/invoicing/app.ts): a complete multi-tenant specification with entities, relations, DTOs, state machine transitions, roles and row rules, idempotent commands, background jobs, cron schedules, webhooks, and views. It has one database per tenant, so the Go target does not take it.
- [Three open-source applications](comparisons.md#three-open-source-applications).
