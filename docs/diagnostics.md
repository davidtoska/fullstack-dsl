# Diagnostics

What the compiler, the generators and the command line can report. Look a code up here when its message and hint were not enough.

```text
[ERROR UNKNOWN_VIEW_FIELD] entities.Task.list[1]: "titel" is not a field of "Task".
  expands to: ui.views.taskList.columns[1]
  hint: Did you mean "title"?
```

- **The path** is the place in what you wrote. `entities.Task.list[1]` is the second entry of `list` on `Task`. "Expands to" is the same place at level 1, and can mostly be ignored.
- **An error** stops everything: no file is written. **A warning** does not, but something will not work as you may think. **An info** is good to know, and often needs nothing.
- If the *shape* of the specification is wrong (an unknown property, a missing one, a value of the wrong type), only that is reported. Correct it, run again, and the deeper checks take their turn.
- `--json` gives the same as data: `severity`, `code`, `path`, `message`, `hint`, `expandedPath`, and `file`, `line` and `column` for what TypeScript or Node found.

The codes are stable. Their texts may be improved.

- [The command line](#the-command-line)
- [Shape and names](#shape-and-names)
- [Names and texts](#names-and-texts)
- [Fields and values](#fields-and-values)
- [Entities, keys and relations](#entities-keys-and-relations)
- [Expressions](#expressions)
- [Lifecycles](#lifecycles)
- [Access, roles and tenants](#access-roles-and-tenants)
- [Level 2](#level-2)
- [Level 3](#level-3)
- [Systems and clients](#systems-and-clients)
- [DTOs and operations](#dtos-and-operations)
- [Steps, jobs and events](#steps-jobs-and-events)
- [Views and routes](#views-and-routes)
- [The IR and the generators](#the-ir-and-the-generators)
- [SQLite](#sqlite)
- [OpenAPI](#openapi)
- [The Go target](#the-go-target)
- [The clients](#the-clients)

## The command line

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `USAGE` | error | The command is not written right. `--help` shows how |
| `UNKNOWN_TARGET` | error | `--targets` names a generator that does not exist. There is always `ir`; the others come from the modules named with `--generators` |
| `GENERATORS_NOT_LOADED` | error | `--generators` names a module that is not there, that throws, or that exports no generator |
| `SPEC_NOT_FOUND` | error | There is no such file, or it is a folder. Name the module |
| `SPEC_IS_JSON` | error | A specification is a TypeScript module. Give the object to a `define…` function and export the result |
| `SPEC_LOAD_FAILED` | error | The module threw, or did not finish. The place is given. An unknown builder such as `f.number` ends here. If imports are what it cannot read, write `"type": "module"` in the nearest `package.json` |
| `SPEC_NOT_EXPORTED` | error | The module exports no specification, or several. Use `export default`, or choose with `--export` |
| `TYPESCRIPT_NOT_FOUND` | error | `--typecheck` uses the project's own TypeScript. Install it: `npm install --save-dev typescript` |
| `TYPE_ERROR` | error | TypeScript rejects the specification. Read the end of the message first; it names what was expected. The compiler runs all the same, and often reports the same mistake with a hint |
| `INIT_WOULD_OVERWRITE` | error | `init` never overwrites. Name a new or empty folder |
| `WRITE_FAILED` | error | The output could not be written: rights, a full disk, a file where a folder is needed, or a manifest that cannot be read |
| `INTERNAL_ERROR` | error | A fault in fullstack-dsl itself. Run with `--debug` and report it |

## Shape and names

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_PROPERTY` | error | There is no such property here, so it would have been ignored. The hint has the one you may have meant |
| `MISSING_PROPERTY` | error | Something required is not there. The hint shows an example |
| `INVALID_VALUE` | error | Not one of the values allowed here, an empty text, a number that cannot be written down, or an object that contains itself |
| `WRONG_TYPE` | error | A text where a list belongs, a plain value where a field belongs, and so on. The hint shows the right form |
| `INVALID_NAME` | error | A name must begin with a letter and hold only letters a to z and digits. Permissions, events and states may hold a little more. What people read goes in the label |

## Names and texts

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `NAME_STYLE` | warning | Entities are written `LikeThis`, fields `likeThis`. The hint has the name |
| `VERSION_FORMAT` | warning | Write the version as `1.2.3` |
| `MISSING_TRANSLATION` | warning | Texts are not given in every language of the application. One warning per language, with the number and the first places. Write `{ en: "…", nb: "…" }`, or take the language away |
| `BUILTIN_TEXT_NOT_TRANSLATED` | warning | Words such as "Edit" exist in English and Norwegian only. In other languages they are English |
| `PLURAL_LABEL_MISSING` | warning | A list is headed with the plural. Add `pluralLabel` beside `label` |
| `NO_DISPLAY_FIELD` | warning | Something refers to this entity, and it has no text to be known by, or only one that is secret or `writeOnly`. Set `displayField` |
| `I18N_DEFAULT_LOCALE` | error | The default language must be among the supported ones |
| `UNKNOWN_LOCALE` | error | So must the fallback language |
| `INVALID_LOCALE` | error | Not a language tag. Write `en` or `nb-NO` |

## Fields and values

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_FIELD` | error | No such field on the entity named. At `eventIdPath`: give a path into the webhook's input, or `header:<Name>` |
| `UNKNOWN_ENTITY` | error | No such entity |
| `UNKNOWN_ENUM` | error | No such enum. Declare it under `enums` with `defineEnum` |
| `UNKNOWN_STRUCT` | error | No such struct. Declare it under `structs` with `defineStruct` |
| `EMPTY_ENUM` | error | An enum needs a value |
| `DUPLICATE_ENUM_VALUE` | error | The same value twice |
| `INVALID_DEFAULT` | error | The default does not fit the field: wrong type, too long, outside the limits, not a value of the enum |
| `TYPE_RANGE` | error | `min` is above `max`, or a limit is not of the field's own kind, such as the 31st of February |
| `HIDDEN_FIELD_AS_NAME` | error | The `displayField` or the key is secret or `writeOnly`. It stands for the record in lists, dropdowns and addresses, where everyone would read it. Choose another field |
| `HIDDEN_FIELD_IN_LIST` | error | A list is searched, filtered or sorted by a field that is secret or `writeOnly`. Whoever asks often enough would learn the value. Take `searchable`, `filterable` or `sortable` away, or the field out of `fullText` or the sorting |
| `INVALID_NUMBER` | error | A length, a count or a period that is not a whole number, or is too small |
| `DECIMAL_INVALID` | error | `scale` must fit within `precision`, and limits are written as text: `"0.00"` |
| `INVALID_PATTERN` | error | `pattern` is not a regular expression |
| `INVALID_CURRENCY` | error | A currency is three capital letters, and the default one must be allowed |
| `UNKNOWN_CURRENCY` | warning | Three letters, but no currency in use. Check the spelling |
| `INVALID_MIME_TYPE` | error | Write `application/pdf` or `image/*` |
| `INVALID_TIMEZONE` | error | Use a name such as `Europe/Oslo` |
| `INVALID_CRON` | error | A schedule has five fields: `0 6 * * 1` |
| `FIELD_CONFLICT` | error | A field cannot be both `readOnly` and `writeOnly` |
| `COMPUTED_NOT_READONLY` | warning | A computed field is never written. Say `readOnly: true` |
| `FIELD_SHADOWS_TRAIT` | error | A trait, the key or the lifecycle already brings the field. Take yours away |
| `REQUIRED_FIELD_NEVER_SET` | warning | Required, read-only, and nothing gives it a value, so no record can be made. Give it a default, or take away `required` or `readOnly` |

## Entities, keys and relations

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_FOREIGN_KEY` | error | The relation names a field that is not there. For `hasMany` it is on the *other* entity |
| `FOREIGN_KEY_NOT_A_REFERENCE` | error | The field exists, but is not `f.ref` to the entity the relation speaks of |
| `UNKNOWN_RELATION` | error | No such relation. Declare it under `relations` first |
| `UNKNOWN_INVERSE_RELATION` | error | `inverse` names a relation the other entity does not have |
| `RELATION_CONFLICT` | error | `through` and `targetKey` belong to `manyToMany` only |
| `MISSING_JOIN_ENTITY` | error | `manyToMany` needs `through`: the entity between the two |
| `MANY_TO_MANY_TARGET_KEY` | error | The entity between them has no reference to the target, or several. Say which with `targetKey` |
| `SET_NULL_ON_REQUIRED_REF` | error | A required reference cannot be emptied. Use `restrict` or `cascade`, or make it optional |
| `RELATION_ON_DELETE_CONFLICT` | error | Two places say different things about what happens on delete. Say it once, on the field |
| `HAS_ONE_NOT_UNIQUE` | warning | Nothing stops a second record. Set `unique: true` on the reference |
| `PRIMARY_KEY_OPTIONAL` | error | A field that is the key must be required |
| `REF_TO_COMPOSITE_KEY` | error | One field cannot point at an entity whose key is several |
| `KEY_REFERENCE_CYCLE` | error | Keys that are each other's keys. One of them needs a key of its own |
| `SEQUENCE_FIELD_NOT_STRING` | error | A number such as `INV-0001` is text |
| `UNIQUE_NOT_SUPPORTED` | error | Money, structured and computed fields cannot be unique. Make a plain field unique |

## Expressions

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `EXPR_MALFORMED` | error | A plain value or a function where an expression belongs. Values go in `e.lit(…)`, and a path has one argument for each step: `e.field("project", "name")` |
| `EXPR_UNKNOWN_REFERENCE` | error | The field or relation read does not exist here. To follow a reference, declare a `belongsTo` relation for it first |
| `EXPR_UNKNOWN_PARAM` | error | `e.param` names a parameter the query does not have |
| `EXPR_SCOPE_UNAVAILABLE` | error | There is no input here, or no record, for the expression to read |
| `EXPR_TYPE_MISMATCH` | error | The two sides are not of the same kind, or the result is not what is wanted: a condition gives true or false |
| `EXPR_NOT_AN_ENUM_VALUE` | error | Compared with a value the enum does not have |
| `EXPR_INVALID_LITERAL` | error | A text that is no date, number or pattern where one is needed |
| `EXPR_AGGREGATE_NOT_COLLECTION` | error | `e.count`, `e.sum` and `e.exists` need a relation to several records |

## Lifecycles

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_STATE` | error | `initial`, `from` or `to` names a state that is not declared |
| `UNREACHABLE_STATE` | warning | No transition leads there. Fine if records arrive in it some other way |
| `DEAD_END_STATE` | warning | At level 1: nothing leads out of it, and it is not marked `terminal` |
| `TRANSITION_FROM_TERMINAL` | warning | Something leads out of a state marked `terminal` |
| `DUPLICATE_TRANSITION` | error | The same action twice |
| `UNKNOWN_TRANSITION` | error | A view offers a transition that is not there |
| `UNKNOWN_STATE_MACHINE` | error | No such state machine |
| `STATE_MACHINE_ENTITY_MISMATCH` | error | The state machine belongs to another entity |
| `MISSING_STATE_FIELD` | error | At level 1 the entity must have the field that holds the state |
| `STATE_FIELD_NOT_AN_ENUM` | error | That field must be an enum of the states |
| `STATE_NOT_IN_ENUM` | error | A state the enum lacks |
| `ENUM_VALUE_NOT_A_STATE` | warning | A value of the enum that is no state, so it is never used |
| `STATE_DEFAULT_MISMATCH` | warning | The field's default is not the initial state |

## Access, roles and tenants

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_PERMISSION` | error | No such permission |
| `UNKNOWN_ROLE` | error | `e.hasRole` names a role that is not declared |
| `NO_AUTH_SCHEME` | warning | Nothing says how people sign in |
| `GRANT_SCOPE_NOT_ALLOWED` | error | The role is given a scope the verb does not list. `true` means `"all"`. Add the scope to the verb, or give one it has |
| `SCOPE_NOT_ENFORCEABLE` | error | A role holds "own", "team" or "department", and no field decides it, or the operation addresses no single record. Add the trait `owned`, or `scope: { team: "…" }` |
| `SCOPE_FIELD_NOT_AN_IDENTITY` | error | The field that decides a scope must be a UUID or a reference |
| `TENANT_FIELD_WITHOUT_TRAIT` | error | A row policy cannot decide the tenant. The trait `tenantScoped` does |
| `ROW_POLICY_CONFLICT` | error | Two policies decide the same scope by different fields |
| `ROW_POLICY_NO_EFFECT` | warning | A policy without operations, or with nothing to say |
| `PERMISSION_UNUSED` | warning | It guards nothing |
| `PERMISSION_NEVER_GRANTED` | warning | No role holds it, not even an administrator, so what it guards cannot be reached. Give it to a role under `can` |
| `ENTITY_NOT_TENANT_SCOPED` | warning | At level 1, with several tenants: say `tenantScoped`, or `sharedAcrossTenants` |
| `TENANT_TRAITS_CONFLICT` | error | Both of those at once |
| `TENANT_SCOPED_WITHOUT_TENANCY` | warning | There is a single tenant, so the trait does nothing |
| `SHARED_ENTITY_REFERENCES_TENANT_DATA` | warning | What all tenants see points at what one of them owns |
| `SHARED_ENTITY_OPEN_TO_STRANGERS` | warning | Anyone can sign up and be the administrator of a workspace, and so change rows that every workspace shares. Leave `write` and `delete` out of the entity's `access`, close sign-up, or give each workspace its own rows |
| `PUBLIC_ACTION_ON_TENANT_DATA` | warning | Nobody is signed in, so nobody knows which tenant's data is meant |
| `FIELD_ACCESS_SCOPED` | error | A field is open or closed for a role in every record alike. Use a verb that is `true` |
| `FIELD_ACCESS_NOT_ALLOWED` | error | The key, the version, the state, and the field a record is known by cannot be hidden. Only setting them can be held back |
| `FIELD_ACCESS_BLOCKS_CREATE` | error | A role may create records, and may not set a field they require. Give it a default |
| `FIELD_ACCESS_NO_EFFECT` | warning | Nobody can set the field through an ordinary save, so there is nothing to guard |
| `DUPLICATE_PLAN_KEY` | error | Two plans with one key |
| `UNKNOWN_FEATURE` | warning | A `featureFlag` that no plan offers, so nobody gets through |
| `UNKNOWN_PLAN_LIMIT` | error | A plan sets a limit that `limits` does not declare |
| `PLAN_LIMIT_NOT_ENFORCEABLE` | error | The entity belongs to no tenant, or is counted by month without the trait `timestamps` |
| `PLAN_LIMIT_CONFLICT` | error | Two limits both count users |
| `PLAN_LIMIT_UNUSED` | warning | No plan sets it |
| `PLANS_WITHOUT_TENANTS` | warning | `limits` or `plans` with a single tenant. They say what each of several may use, so they do nothing |

## Level 2

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `COMPACT_ACCESS_WITHOUT_READ` | error | `access` without `read`: nobody could see the records |
| `COMPACT_SCREEN_WITHOUT_ACCESS` | error | A list, a page or a form, and no `access` |
| `COMPACT_RELATED_WITHOUT_ACCESS` | error | A related list of records nobody can be let in to read. Give that entity `access: { read: true }` |
| `COMPACT_FORM_WITHOUT_WRITE` | error | A form nobody could save. Add the verb `write` |
| `COMPACT_TRANSITION_WITHOUT_PERMISSION` | error | A transition without `permission` uses `write`, and there is none |
| `COMPACT_UNKNOWN_ENTITY` | error | A role, a verb or a client names an entity that does not exist |
| `COMPACT_UNKNOWN_VERB` | error | A role, a transition, a field or another verb names a verb the entity does not have |
| `COMPACT_VERB_GRANTED_ELSEWHERE` | error | The verb follows another one. Give the role that one |
| `COMPACT_VERB_CYCLE` | error | Verbs that point at each other. One of them must be `true` or a list of scopes |
| `COMPACT_UNKNOWN_HOME` | error | `home` is neither an entity with a list nor a route |
| `COMPACT_UNKNOWN_MENU_ITEM` | error | The same, for `menu` |
| `COMPACT_NO_START_PAGE` | error | No entity has a list, so there is nothing to show first |
| `COMPACT_NAME_COLLISION` | error | Two things come to the same derived name, such as the resource `news` of both `News` and `New`. Give one a `resource` |
| `COMPACT_COMPOSITE_KEY_WITH_FORM` | error | A record known by several fields has no address. Use an ordinary key and a unique index, or `update: false` |

## Level 3

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `FEATURE_NEED_MISSING` | error | A feature needs an entity that no feature brings. Add the feature that does |
| `FEATURE_LISTED_TWICE` | error | A feature can be used once. Tasks, notes and deals can be about several entities |
| `FEATURE_NAME_COLLISION` | error | Two features bring an entity, an enum or a relation of the same name |
| `FEATURE_UNKNOWN_ENTITY` | error | Changing, adding to, or giving access to an entity the feature neither brings nor says it needs |
| `FEATURE_UNKNOWN_FIELD` | error | `customizeFeature` names a field that is not there |
| `FEATURE_FIELD_EXISTS` | error | `addFields` with the name of a field that is there. Name it under `dropFields` as well to take its place |
| `FEATURE_ADMIN_ROLE` | error | The administrator may do everything. Make another role for somebody who may do less |
| `FEATURE_SIGNUP_CLOSED` | warning | Several organisations, closed sign-up: only the first workspace can be made |
| `FEATURE_SIGNUP_ONE_TENANT` | error | One organisation has nothing to sign up for. Leave `signup` out |
| `FEATURE_NOT_ON_SERVER` | error | A client lists a feature the server does not have |

## Systems and clients

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `SYSTEM_WITHOUT_CLIENTS` | error | Nobody could use it |
| `CLIENT_WITHOUT_ROLES` | error | A client for no role |
| `CLIENT_UNKNOWN_ROLE` | error | A role the server does not have |
| `CLIENT_NAME_COLLISION` | error | Two clients would have the same address |
| `CLIENT_ROUTE_FOR_NOBODY` | warning | A page none of the client's roles may open |
| `CLIENT_FIELD_FOR_NOBODY` | warning | A field none of them may see, or set |
| `GENERATOR_WITHOUT_SYSTEMS` | error | This generator takes one application only |

## DTOs and operations

These come from level 1, or from what stands under `extend`.

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_DTO` | error | No such DTO |
| `UNKNOWN_OPERATION` | error | No such operation |
| `UNKNOWN_ERROR_CODE` | error | An operation lists an error that `errors` does not declare |
| `UNKNOWN_CACHE_TAG` | error | `invalidates` names neither an operation nor a tag |
| `UNKNOWN_TOPIC` | error | A stream's topic is neither an entity nor an event |
| `UNKNOWN_HOOK` | error | No such hook |
| `ERROR_CODE_KEY_MISMATCH` | warning | An error's key and its `code` differ |
| `DTO_PICK_AND_OMIT` | error | Use one of them |
| `DTO_META_UNAVAILABLE` | error | `includeMeta` asks for a field whose trait the entity lacks |
| `DTO_DUPLICATE_FIELD` | error | One name twice in what is sent |
| `DTO_DIRECTION_MISMATCH` | error | A DTO for reading used as input, or the other way round |
| `DTO_INCLUDE_CYCLE` | error | DTOs that contain each other |
| `INCLUDE_DTO_ENTITY_MISMATCH` | error | The nested DTO is of another entity than the relation leads to |
| `SECRET_EXPOSED_IN_READ_DTO` | error | It would send a secret or write-only field, or nest a record that such a reference leads to. Omit it |
| `READONLY_IN_WRITE_DTO` | error | It would accept a read-only field, or the state, which only transitions change |
| `MISSING_REQUIRED_VALUE` | error | A step or a call leaves out something required |
| `VERSION_WITHOUT_VERSIONED` | error | `requireVersion` needs the trait `versioned` |
| `OPTIMISTIC_LOCK_WITHOUT_VERSIONED` | warning | The same, for a command |
| `DETAIL_ONLY_IN_LIST_DTO` | warning | A field marked `detailOnly` is sent with every row of a list |
| `RESOURCE_DTO_ENTITY_MISMATCH` | error | The DTO is of another entity than the resource |
| `RESOURCE_MISSING_DTO` | error | Creating needs `createDto`, updating `updateDto` |
| `RESOURCE_FEATURE_UNSUPPORTED` | error | Archiving, history or transitions, on an entity without what they need |
| `PAGINATION_ON_SINGLE_RESULT` | warning | One record has no pages |
| `QUERY_PARAM_UNUSED` | warning | A parameter that changes nothing. Read it with `e.param`, or remove it |
| `HTTP_ROUTE_COLLISION` | error | Two operations at one address |

## Steps, jobs and events

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_STEP_TARGET` | error | A step changes a record that no earlier step has loaded |
| `IMMUTABLE_FIELD_ASSIGNED` | error | A step sets a field that never changes |
| `UNDECLARED_ERROR_CODE` | warning | An `assert` fails with a code that `errors` does not declare |
| `UNKNOWN_EVENT` | error | No such event |
| `UNKNOWN_JOB` | error | No such job |
| `UNKNOWN_EMAIL_TEMPLATE` | error | No such template |
| `SCHEDULE_JOB_REQUIRES_PAYLOAD` | error | The job needs something the schedule does not give it |

## Views and routes

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `UNKNOWN_VIEW` | error | No such view |
| `UNKNOWN_VIEW_FIELD` | error | A list, a page or a form shows a field that is not there |
| `UNKNOWN_ROUTE` | error | No such route |
| `UNKNOWN_ROUTE_PARAM` | error | The route does not take that parameter |
| `ROUTE_PARAM_MISSING` | error | It needs one that is not given |
| `ROUTE_PARAM_NOT_IN_PATH` | error | Declared, but there is no `:name` in the path |
| `ROUTE_PARAM_UNDECLARED` | warning | In the path, but not declared. It is read as text |
| `INVALID_ROUTE_PATH` | error | An address starts with one `/`, and has no spaces, `?` or `#` |
| `DUPLICATE_ROUTE_PATH` | error | Two routes at one address |
| `UNUSED_VIEW` | warning | No route leads to it |
| `INVALID_VIEW_SOURCE` | error | A list needs several records, a page needs one |
| `INVALID_ACTION_TARGET` | error | A button for something that is not a command, or offers no export |
| `FIELD_KIND_UNSUPPORTED` | error | That kind of field cannot be sorted by, searched, added up or used as a heading |
| `COLUMN_NOT_SORTABLE` | warning | Add `sortable: true` to the field |
| `FILTER_NOT_FILTERABLE` | warning | Add `filterable: true` to the field |
| `VIEW_SEARCH_UNSUPPORTED` | warning | No field is `searchable` |
| `FORM_MISSING_REQUIRED_FIELD` | warning | A required field without a default is not on the form, so saving a new record would fail |
| `FORM_OPERATION_UNSUPPORTED` | error | The form creates or changes what its resource does not let it |
| `SECTION_SOURCE_MISSING` | error | A related list without `source` |
| `UNKNOWN_SECTION_SOURCE` | error | Neither a relation the DTO includes nor an operation |
| `SECTION_FEATURE_UNAVAILABLE` | error | History, comments or attachments, without the trait for it |
| `SECTION_COMPONENT_MISSING` | error | A custom section needs `componentName` |
| `BOARD_MISSING_STATE_FIELD` | error | A board's columns are states, and its DTO does not carry the state |

## The IR and the generators

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `IR_INVALID` | error | The document is not an IR |
| `IR_VERSION_UNSUPPORTED` | error | It was written by another version. Compile the specification again |
| `IR_HASH_MISMATCH` | error | It was changed by hand. Change the specification instead |
| `GENERATOR_PATH_COLLISION` | error | Two generators write the same file |

## SQLite

These come from the generators, so `--check` shows them for the targets it is given.

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `SQL_COLUMN_NAME_COLLISION` | error | Two fields become one column: `fooBar` and `foo_bar`. Rename one |
| `SQL_RESERVED_NAME` | error | SQLite uses the name itself. The label can say anything |
| `SQL_OBJECT_NAME_COLLISION` | error | Two indexes, or an index and a table, share a name |
| `SQL_TABLE_NAME_COLLISION` | error | Two entities become one table |
| `SQL_KEY_NOT_SHARED` | error | An entity all tenants share refers to one whose `natural` key is chosen within each tenant, so the same key can stand for several records. Give that one the default key |
| `SQL_INDEX_SKIPPED` | warning | The condition of the index cannot be worked out by the database. If the index was `unique`, nothing keeps it so |
| `SQL_CONSTRAINT_SKIPPED` | info | SQLite has no regular expressions. The Go target checks a field's `pattern` itself. An invariant with `e.matches` is not checked |
| `SQL_RULE_NOT_ENFORCED` | info | A rule that needs who is asking, the time, or another table cannot be a constraint. **The Go target does not check it either.** Use a transition's `guard`, or a row rule under `rules`, where you can |
| `SQL_DECIMAL_APPROXIMATE` | info | Decimals of more than 15 digits are stored exactly, and compared to about 15 |

## OpenAPI

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `OPENAPI_FILTER_NAME_CLASH` | warning | A filter has the name of another parameter, such as `sort`, and is left out |

## The Go target

An error here means that no application is generated. A warning says what is left out. [go-target.md](go-target.md) explains the whole.

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `GO_TENANCY_NOT_SUPPORTED` | error | `databasePerTenant`. All tenants share one SQLite file |
| `GO_NO_ADMIN_ROLE` | error | No role is an administrator, so nobody could ever sign in |
| `GO_NO_ADMIN_CLIENT` | error | In a system, no client lets the administrator in |
| `GO_CLIENT_NAME` | error | The client's name gives an address that is taken. Rename it |
| `GO_ROUTE_RESERVED` | error | The application needs the address itself: `/login`, `/logout`, `/signup`, `/settings`, `/static`, `/api`, `/healthz`, `/readyz` or `/_`. Give the entity another `path` |
| `GO_ROUTE_CONFLICT` | error | Two addresses that both match something, and neither is more specific: `/teams/:id/edit` and `/teams/tickets/:id`. Or `:id` twice in one. Go refuses to start with them. Change the `path` of one |
| `GO_PATTERN_NOT_SUPPORTED` | error | A `pattern` that Go cannot read: looking ahead or back, referring back to a group, `\u` and `\c`, some `\p{…}`, and more than 1000 repeats. Write a simpler one, and the rest as `validate` |
| `GO_NO_START_PAGE` | error | None of the pages can be made |
| `GO_ROUTE_NOT_SUPPORTED` | warning | A route with other parameters than `:id`, or a form for what cannot be saved |
| `GO_PUBLIC_ROUTE_NOT_SUPPORTED` | warning | Every page asks people to sign in |
| `GO_VIEW_NOT_SUPPORTED` | warning | Boards, dashboards and custom views; only lists, pages and forms are made |
| `GO_SECTION_NOT_SUPPORTED` | warning | Sections other than fields, related lists and history |
| `GO_FIELD_NOT_SUPPORTED` | warning | Struct, list, map, JSON, file and byte fields have no column or form control |
| `GO_SEARCH_NOT_SUPPORTED` | warning | `searchable` on something that is not text. It is not searched |
| `GO_SEQUENCE_NOT_SUPPORTED` | warning, error | Numbers from `sequences` are not handed out, and the field stays empty. It is an error when the field is required and has no default, since nothing could be created |
| `GO_PLAN_NOT_SUPPORTED` | info | A workspace starts on the first plan, and nothing in the application moves it to another |
| `GO_FILTER_NOT_SUPPORTED` | warning | Filters are made for enums, booleans and references |
| `GO_ACTION_NOT_SUPPORTED` | warning | Buttons on rows, on several rows, and for commands |
| `GO_CONDITION_NOT_APPLIED` | warning | A form field that shows or locks itself needs a script. It is always shown |
| `GO_ENTITY_NOT_SUPPORTED` | warning | A key of several fields gives no address. The entity is left out |
| `GO_EFFECT_NOT_EXECUTED` | warning | Steps other than `setFields` on the record and `assert` are not run, and none in `beforeSave` and `afterSave` |
| `GO_EXPRESSION_NOT_SUPPORTED` | warning | It cannot be worked out in SQLite, or it reads a reference or an amount of money that a transition asks for. **A condition then counts as false**: a guard or an access rule denies. A value is not written |
| `GO_API_NOT_SERVED` | warning | Commands, queries, streams, uploads, webhooks, CSV import, and creating what requires a field that cannot be sent. The address answers 501 |
| `GO_API_FIELD_NOT_SERVED` | warning | A property the JSON API leaves out: computed, struct, list, map, JSON, file and byte fields, and some nested records |
| `GO_API_PATH_TAKEN` | warning | The operation's address belongs to a page or to the application itself |
| `GO_AUTH_SCHEME_NOT_SUPPORTED` | warning | People sign in with a session cookie, whatever else is declared |
| `GO_SECURITY_SETTING_NOT_ENFORCED` | warning | A second factor, how long the audit log is kept, or approval by two people. See to it in another way |

## The clients

From the targets `elm` and `react`. What they leave out is on the server's own pages.

| Code | Severity | Meaning, and what to do |
| --- | --- | --- |
| `CLIENT_VIEW_NOT_SUPPORTED` | warning | A board, a dashboard, a custom view, or a page for a query or a command. Only the lists, pages and forms of resources are made |
| `CLIENT_SECTION_NOT_SUPPORTED` | warning | Sections other than fields, such as related lists and history |
| `CLIENT_FIELD_NOT_SUPPORTED` | warning | A nested record, a type without a control, or an amount of money in a form |
| `CLIENT_ACTION_NOT_SUPPORTED` | warning | Buttons on rows, and filters on something other than choices, references and yes or no |
