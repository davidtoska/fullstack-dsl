# What the format holds: four comparisons

These applications were written to find out how far the format reaches, and what the compact form saves.

- [The helpdesk, written both ways](#the-helpdesk-written-both-ways)
- [Three open-source applications](#three-open-source-applications)
- [The three, written both ways](#the-three-written-both-ways)

## The helpdesk, written both ways

[examples/apps/helpdesk/compact.ts](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/helpdesk/compact.ts) is the helpdesk of [app.ts](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/helpdesk/app.ts) in the compact form: 222 lines against 467.

| | Result |
|---|---|
| SQLite schema | Same tables, columns, constraints and indexes. One column stands elsewhere: a status derived from the lifecycle comes after the declared fields. |
| API | The same 21 actions on the same addresses with the same input and output. |
| Permissions | The same for every action but three: by hand, `team.manage` covers creating, changing and deleting a team; here there are `team.write` and `team.delete`. |
| Roles and rows | The same grants for lead, agent and viewer, and the same resolved row access for every entity. |
| Pages | The same views and routes. The list of teams has a search box, and the columns of a related list sort where their fields allow it. |
| Go application | Built without diagnostics, and the whole end-to-end suite passes against it. |

The end-to-end tests in [tests/go-app.test.ts](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/go-app.test.ts) run twice, once per way of writing it: two applications, each built, started on its own database, seeded through its own pages and used as each kind of user. `npm run demo:helpdesk -- --compact` starts the one generated from the compact file.

## Three open-source applications

To see what the format can hold, three large applications were written in it from their own source code: [`plane/app.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/plane/app.ts), [`calcom/app.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/calcom/app.ts), and [`ghost/app.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/ghost/app.ts). Each file says which tables it covers and marks every place where the format could not say what the application does with a `GAP` comment and what was written instead.

```bash
npm run probe:oss              # validation, SQLite, OpenAPI, Go: how far each one gets
npm run probe:oss -- --run     # also build and start each generated application (needs Go)
npm run probe -- examples/apps/ghost/app.ts --verbose   # one of them, with every diagnostic
```

| | Plane | Cal.com | Ghost |
| - | - | - | - |
| What it is | Project management, multi-tenant | Scheduling, public booking pages | Publishing, one site per installation |
| Entities / fields / relations | 23 / 139 / 52 | 18 / 164 / 40 | 25 / 165 / 46 |
| State machines (transitions) | 1 (5) | 1 (4) | 4 (14) |
| Roles / permissions / row policies | 3 / 29 / 10 | 2 / 14 / 15 | 5 / 25 / 5 |
| Validation | 3 warnings | 3 warnings | 2 warnings |
| SQLite: tables created | 38 | 23 | 39 |
| OpenAPI operations | 130 | 82 | 120 |
| Go: views rendered | 45 of 45 | 40 of 41 | 46 of 47 |
| Go: pages answering after sign-up | 30 | 25 | 28 |

All three compile, SQLite creates every table, and the generated Go applications build and start. The warnings are gaps the validator itself points at: a public query on tenant data and a parameter it does not use (Plane), states no transition leads to (Cal.com, whose bookings are born either accepted or pending), and required fields that something outside the specification has to fill (an invitation's token in Ghost, a public board's address in Plane).

**What fits.** The data model, nearly without loss: fields and their limits, enums, references and what happens on delete, composite and natural keys, partial unique indexes (Cal.com's own guard against double booking is one), invariants across columns, full-text search. Lifecycles that a person drives. Roles and what they are granted. Rules about a row that read its own columns, a parent's columns, or its own list of children: "an active member of this project", "a co-author of this post", "the first author". Admin screens: 132 of the 133 views are a list, a detail page, or a form. Webhooks in and out, jobs, schedules, and ports to other systems, as declarations.

**What does not.** In the order it hurt:

1. **Who the user is.** All three have a user with a profile that rules read (a time zone, a role, a status), and all three reference users everywhere. The format has an actor with an id and nothing else. Either a user is a bare uuid nobody can pick from a list (Plane), or it is an entity of your own that nothing ties to who is signed in, so `own` scopes stop working and every rule compares a field by hand (Cal.com, Ghost). Ghost has two kinds of signed-in person, staff and members; the second kind could only be data.
2. **Access through membership, with a role per membership.** Roles are global to a tenant. Plane's role per project and Cal.com's per team decide most of what those products allow. A rule can look through the row's own members, but it cannot follow a relation first ("the event type's team has a membership for me"), and a grant cannot depend on it at all.
3. **Access per field that depends on the record.** Ghost lets only editors change visibility. That can now be said ([access per field](security.md#access-per-field)), but it is the same for every record: a contributor cannot be let in on their own drafts only.
4. **Logic over sets and over time.** Finding a free slot (Cal.com), archiving everything idle for three months (Plane), sending to everyone a filter matches (Ghost). Steps act on one record, and expressions have no arithmetic on time (`now + notice`). Each became one hook, which is honest but leaves the heart of Cal.com outside the specification.
5. **Lifecycles the format's state machine does not cover.** States that are rows the customer edits (Plane's workflow). A first state that depends on the data (Cal.com). One action with two outcomes (publishing an email-only post in Ghost). And no step can take a transition: a command that cancels a booking has to overwrite the status field, past the guards.
6. **Work at a time taken from a record.** A reminder a day before the meeting, a post published at its own time. A job can be delayed by a fixed number of seconds only, so all three poll.
7. **Many-to-many that means something.** The relation kind exists, and both ends of its join entity are now checked, but nothing uses it: no form edits a post's tags, no rule or view reads through it, and an order within the list (the first author is the primary one) has to be a join entity of your own.
8. **Structure that is data.** Booking questions defined per event type, workflows a customer assembles, filters stored as text. They can be stored as JSON and no more.
9. **Smaller things.** A sequence per parent, or with a prefix taken from one (`PROJ-12`). Uniqueness among the rows not yet deleted. Slugs made unique by counting. A value kept three ways (document, HTML, plain text). Conditions on archive and delete. Public pages addressed by two names (`/username/event`). References to "a row of some table" (polymorphic).

Writing them also found three faults in the generators, all fixed: two full-text indexes with the same name produced a schema SQLite rejected (now `SQL_OBJECT_NAME_COLLISION`); the Go target ignored a resource's save steps without saying so (now `GO_EFFECT_NOT_EXECUTED`); and a value it could not work out for a transition was written to the column as `0` (now the field is left alone). And it is why the Go target learned to evaluate relation paths and aggregates: without them Plane's projects were visible to nobody.

**How much is mechanical.** [`scaffold.ts`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/scaffold.ts) turns one short description per entity into its DTOs, resource, list, detail page, form, routes, and menu entry. Those descriptions are about 15 % of each file (some 220 of 1 500 lines) and produce 40–52 % of the resulting specification. The helper is local to these examples and no part of the format. Each of the three is also written in the [compact form](#the-three-written-both-ways), which needs no helper and takes in the permissions, row rules and lifecycles as well.

`tests/oss-examples.test.ts` keeps all of this true: every rule, guard, and assigned value the Go target compiled for the three is prepared against the generated schema in SQLite, and Plane is run for real: an administrator, a member, a guest, and a second workspace each see exactly the projects and issues the rules give them, in lists and by address.

## The three, written both ways

[Plane](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/plane/compact.ts), [Cal.com](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/calcom/compact.ts) and [Ghost](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/ghost/compact.ts) are each written in the compact form next to their `app.ts`. [tests/compact-oss.test.ts](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/compact-oss.test.ts) holds the two against each other, and [tests/oss-examples.test.ts](https://github.com/davidtoska/fullstack-dsl/blob/main/tests/oss-examples.test.ts) asks the same of both, including Plane built, started and used as an administrator, a member, a guest and a second workspace.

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
