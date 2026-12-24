# Changelog

Breaking changes come first. Before 1.0, a minor version may have them.

## 0.3.0

The package is the types alone. The code is an example of how to use them.

### Breaking

- **`fullstack-dsl` exports types, and no code.** The `define…` functions, the compiler, the command line and `init` are in `fullstack-dsl-toolkit`, in `examples/`. Change `from "fullstack-dsl"` to `from "fullstack-dsl-toolkit"`. The generators are in `fullstack-dsl-toolkit/generators`, and what was `fullstack-dsl/toolkit` is `fullstack-dsl-toolkit/internals`.
- **The command line has no generators of its own but `ir`.** Name where the others are: `--generators fullstack-dsl-toolkit/generators`. Any module that exports generators will do, so your own can be run too. `UNKNOWN_TARGET` lists what was found.
- `builtinGenerators` is called `exampleGenerators`, and the id of the SQLite generator is `sqlite`, as on the command line. It was `sql-sqlite`.
- In the repository, `src/examples` is `examples/apps`, `src/generators` is `examples/generators`, and the rest of the code is in `examples/toolkit`.

### New

- `irGenerator` is exported by the toolkit itself, since it belongs to no target.
- **Clients in Elm and in React**: the targets `elm` and `react` write an application for the browser for each client of a system, against the JSON API of the Go server. See [systems.md](docs/systems.md#clients-of-their-own).
- The support example has a third client, an overview for the administrator, and `npm run demo:support -- --clients elm` (or `react`) runs all three against one server.

## 0.2.0

The three levels, systems of one server and several clients, the Go target, and the work to make all of it ready for production.

### Breaking: specifications

- **A property that does not exist is an error**, at every level. It used to be ignored. So are values outside a closed set, names that cannot be used, and expressions that are not expressions. When the shape is wrong, only that is reported; the deeper checks run once it is right.
- `defineFeature` must name the entities of other features it refers to, in `needs`.
- `features.tasks({ about })` also puts a list of tasks on the page of what they are about.
- `f.decimal` without its options is a diagnostic and no longer throws.
- **The state follows the lifecycle alone.** A state field you declare yourself (`lifecycle.field`) is read-only and begins as `initial`. It could be written through the API before, past the transition and its permission. At level 1, a write DTO cannot `pick` it.
- `true` for a verb with scopes means `"all"`, and is refused where the verb does not offer `"all"`. It gave everything before, without a word.
- A secret or `writeOnly` field cannot be `searchable`, `sortable` or `filterable` (`HIDDEN_FIELD_IN_LIST`).
- A field that is secret or `writeOnly` cannot be the `displayField` or the key (`HIDDEN_FIELD_AS_NAME`).
- A time of day has no fractions of a second, in a default or an expression: `"12:30:15.5"` is refused. No form and no call to the API could send it.
- **A `natural` key cannot be changed once the record exists**, by people or by a transition. The history stayed behind under the old key.
- A date must be a day the calendar has: `2026-02-31` is refused.
- Money, structured and computed fields cannot be `unique` (`UNIQUE_NOT_SUPPORTED`). It was accepted before, and not kept.
- `onDelete` on a relation now has effect. If the field says something else, that is an error.
- **`e.div` keeps the fraction**, in constraints and in the Go application. Between whole numbers it used to be thrown away, as it was for decimals that happened to be whole: 5.00 / 2 gave 2.
- **Decimals that are added, subtracted or multiplied are rounded before they are compared**, to the decimals they can have. Correct sums such as 0.10 + 0.20 = 0.30 were refused. The result of a division is compared by its first 15 digits, and to ten decimals, so that a margin of exactly 20 % is not less than 0.2. What a transition assigns is rounded to what the field holds, also a number that is written out, and a half goes away from zero.
- A list or a nested record that follows a secret reference is refused (`SECRET_EXPOSED_IN_READ_DTO`): it told what the reference held.
- A moment or a time of day in an expression is compared in the form it is stored in, so that `"2026-05-01T10:00:00Z"` is equal to itself.
- A shared entity cannot refer to one whose `natural` key is chosen within each tenant (`SQL_KEY_NOT_SHARED`).
- The Go target refuses a `pattern` Go cannot read (`GO_PATTERN_NOT_SUPPORTED`), which was accepted and never applied; addresses its router cannot choose between (`GO_ROUTE_CONFLICT`), which stopped the application at start; and a required field that only `sequences` would fill.
- The contract describes `f.time` with a pattern, `HH:MM` or `HH:MM:SS`. The format `time` promised an offset.
- Two clients whose names give the same address are refused when compiled, whatever the target.
- An English variety such as `en-GB` gets the built-in English words.

### Breaking: the compiler

- **`IR_VERSION` is 0.3.0**, and an IR of another version is refused. Compile again.
- `contentHash` covers `resolved` as well as `spec`, and the keys of both are sorted. All hashes change. `resolved.order` has the order roles and limits were written in.
- The field that names a record is written into the entity when it was not given, and a final state gets `terminal`.
- `writeGeneratedFiles` returns `stale`, `removed` and `replaced` too, and writes a manifest, `.fullstack-dsl.json`. Commit it.

- **`fullstack-dsl` exports only what a specification is written and compiled with.** The parts the library is made of, such as `resolveModel` and `expandCompactApp`, are in `fullstack-dsl/toolkit`, and may change in any version. All types are still in both.

### Breaking: the command line

- Exit codes: 2 for a wrong command, 3 when the specification cannot be loaded, 4 for an internal error. All of these were 1.
- Problems are written to stderr, also those of the generators.
- `--check` runs the generators it is given, in memory, and fails on their errors.
- `--typecheck` goes on after a type error, so that one run reports what the compiler and the targets have to say as well. The exit code is still 1, and nothing is written. In the JSON, `stage` is how far the run came.

### Breaking: the generated application

- **The database schema has changed**: `sys_users` has a new column, `sys_security_log` is new, the audit log is guarded by more triggers, and roles in a constraint are sorted. A database made earlier is migrated at the first start, after a backup.
- **A `natural` or `composite` key is unique within the tenant** in `"sharedSchema"`: the primary key is `tenant_id` and the key. One workspace could take a key from the others, and find out which were in use.
- **A secret or `writeOnly` field called `name` or `title` no longer names the record.** Everyone who could read a reference to the record could read it, in lists, on pages and in dropdowns.
- The default of an `f.datetime` is stored like every other moment, in UTC with three decimals: `"2026-05-01T10:00:30.000Z"`.
- **The values of a field with `privacy: "secret"` are never written to the audit log**, only that it changed. Values that are there from before stay in the database file.
- A record whose page offers a transition with a guard that reads the input could not be shown at all. The transition is offered now, and the guard decides when it is sent.
- A form must send back its hidden version field, also for entities without the trait `versioned`. Scripts that post forms have to read the form first.
- `defaultRateLimit` is applied, to each signed-in user.
- Where sign-up is closed or there is a single organisation, the first workspace needs a setup code. Only a visitor on the machine itself does without, when no setting and no header points to a proxy.
- **A `secret` or `writeOnly` property left out of a `PUT` keeps its value**, and `null` empties it. It used to be erased by whoever sent back what they had read.
- **The API writes every decimal with all its decimals**: `"5.00"`, where short ones used to be `"5"`. So does the audit log.
- Whole numbers and amounts beyond 9007199254740991 are refused, in forms and in the API. A currency is three capital letters.
- A record with a number for a key is found only by the key as it is written: `/items/01` is not `/items/1`. A change made that way did not show in the record's history.
- A search text has at most 200 characters.
- A field missing from a posted edit form is left as it is. To clear it, send it empty. A tick box that is missing is still not ticked.
- A `pattern` Go cannot read stops the application at start. It used to be ignored.
- The log is structured, and the line that says where the application listens looks different.

### New at levels 2 and 3

- `customizeFeature`: other labels, fields, screens and rights for a finished feature.
- `features.organizations`, `features.deals` and `features.notes`; `contacts({ organization })`; `about` with several entities; `adds` in `defineFeature`.
- `roles`, `home`, `menu`, `security`, `limits`, `plans` and `signup` for `defineFeatureApp`.
- `screens: "auto"` makes the list, the page and the form from the fields.
- The editor checks `defineFeature` as it checks level 2.
- Seven kinds of fields: `f.float`, `f.time`, `f.duration`, `f.phone`, `f.uuid`, `f.map` and `f.bytes`.
- Any kind of key works in lists, pages and forms.

### New in the compiler

- Diagnostics with a place, a reason and a suggestion for mistakes that used to crash, or pass unseen: missing translations, required fields nothing can fill, columns that would collide in the database, addresses that are not addresses.
- The Go target reports what used to be left out in silence: `sequences`, plans after the first, `searchable` on what is not text, and a condition or value that reads an input it cannot collect. A transition with such a value always failed.
- Warnings for shared entities that strangers can change (`SHARED_ENTITY_OPEN_TO_STRANGERS`), and for limits and plans with a single tenant (`PLANS_WITHOUT_TENANTS`).
- In a system of features, a client has the screens that are guarded by another entity's verb (`"Project.read"`). They were missing for all but the administrator.
- A `path` that is `/`, or ends in `/`, gives the pages below the list proper addresses.
- `parseIR` reads a stored IR, and checks its version and hash.
- Decimals of more than 15 digits, letter case, and limits on decimals are handled in SQLite as they are written, or reported. The Go application orders and compares them as numbers, and stores each in one form, with all its decimals.

### New on the command line

- `init` writes a project that is ready to run. The name keeps its letters, and backups and the built program are kept out of version control.
- A file nobody generated that stands where a generated one goes is replaced, and listed as `replaced`. `--prune` deletes nothing behind a link that leads out of the output folder.
- `--json`, `--typecheck`, `--print`, `--prune`, `--quiet`, `--debug` and `--version`.

### New in the generated application

- Migration at start, with `migrate -dry-run`, `-rename` and `-allow-data-loss`.
  - Workspaces without a plan get the first one, also when plans are added to an application in use.
  - The records of several workspaces are never joined, whatever flags are given. With one workspace, leaving workspaces out asks nothing.
  - Fewer decimals in a field are refused when a number has more than it now holds. With `-allow-data-loss` it gets the nearest value, and text that is no number becomes empty, not 0.
  - Records of a single organisation cannot be given to workspaces, nor records without an owner to the trait `owned`. The refusal says so, and no longer suggests renaming some other column to `tenant_id` or `owner_id`. Such a rename to `tenant_id` hid every record, and is refused.
  - The plan is made again once the database is locked, so two migrations at once cannot spoil each other's work.
- `backup` and `reset-password`.
- People change their own password; administrators give temporary ones, and see a security log.
- Names of people instead of identifiers in lists, pages and history.
- Settings in the environment, `-public-url`, trusted proxies, time zones, health checks, an orderly stop, logs as JSON with an id for each request, and a `Dockerfile`.
- A decimal with more digits than its `precision` allows is refused.
- Saving a form writes only what somebody changed. It used to clear a reference the person could not choose, or that was not among the first 500; to drop the seconds of a time, and move it an hour when the clocks change; and to log unchanged decimals. The API too takes back what it gave, also for fields that are closed.
- **An edit form no longer has the values of secret and `writeOnly` fields.** They were in the page for everyone who could change the record, and so was a new one that someone else had just saved. The form says that something is stored, and an empty control leaves it as it is. To empty such a field, use the API.
- A reference to a record whose key ignores letter case holds the key as that record has it. It was kept as typed, and then missing from filters and related lists. References stored before are not changed.
- A record whose date with a time came from the field's default can be saved in the edit form. The control was empty, and the form was refused.
- Line breaks at the start of a text stay when it is saved in a form.
- Large amounts are read exactly in forms. They could be refused, or saved one minor unit off.
- An `f.time` may have seconds, and is stored as `HH:MM` when there are none.
- Entities that are both `sharedAcrossTenants` and `auditable` can be saved.
- The exported CSV also defuses formulas in references and currencies.
- The unit of a duration and the label of a menu group are shown.
- Protection against overwriting for every entity. Limits on what a request may hold, and on guessing passwords.

### Documentation

- The README is an introduction now, and the rest has moved to [docs](docs/level-2.md). [docs/diagnostics.md](docs/diagnostics.md) explains every code. [llms.txt](llms.txt) is for AI agents.

## 0.1.0

The first version: the full format, now called level 1, and its compiler to an IR.
