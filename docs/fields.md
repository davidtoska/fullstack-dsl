# Fields, traits, relations and expressions

The vocabulary shared by all levels.

- [Kinds of fields](#kinds-of-fields)
- [Options](#options)
- [Types without a field](#types-without-a-field)
- [Traits](#traits)
- [Relations](#relations)
- [Expressions](#expressions)

## Kinds of fields

A field is made with `f`. Its first argument holds the options of its kind and the [options all fields take](#options). `f.enum`, `f.ref`, `f.struct`, `f.list` and `f.map` take what they are of first, and the options second.

```ts complete
import { defineCompactApp, defineEnum, f } from "fullstack-dsl-toolkit";

export default defineCompactApp({
  app: { id: "library", name: "Library", version: "0.1.0" },
  tenancy: "single",
  enums: { Shelf: defineEnum([{ value: "novels", label: "Novels" }, { value: "facts", label: "Facts" }]) },
  entities: {
    Author: { label: "Author", pluralLabel: "Authors", fields: { name: f.string({ label: "Name", required: true }) }, access: { read: true, write: true }, screens: "auto" },
    Book: {
      label: "Book",
      pluralLabel: "Books",
      fields: {
        title: f.string({ label: "Title", required: true, maxLength: 200, searchable: true, sortable: true }),
        authorId: f.ref("Author", { label: "Author", onDelete: "setNull", filterable: true }),
        shelf: f.enum("Shelf", { label: "Shelf", required: true, default: "novels", filterable: true }),
        pages: f.int({ label: "Pages", min: 1 }),
        weight: f.decimal({ label: "Weight in kg", precision: 5, scale: 2, min: "0" }),
        price: f.money({ label: "Price", defaultCurrency: "EUR", minMinor: 0 }),
        reading: f.duration({ label: "Reading time", unit: "hours" }),
        published: f.date({ label: "Published", sortable: true }),
        lent: f.bool({ label: "Lent out", required: true, default: false, filterable: true }),
      },
      access: { read: true, write: true },
      screens: "auto",
    },
  },
  roles: { admin: { label: "Administrator", admin: true } },
});
```

| Field | Options of its own | In SQLite | In the API |
| --- | --- | --- | --- |
| `f.string` | `minLength`, `maxLength`, `pattern`, `trim`, `caseInsensitive`, `format` | `TEXT` | text |
| `f.text` | `minLength`, `maxLength`, `richFormat` (`"plain"` or `"markdown"`) | `TEXT` | text |
| `f.email` | as `f.string`. At most 254 characters, and the letter case does not matter | `TEXT` | text, `email` |
| `f.url` | at most 2048 characters | `TEXT` | text, `uri` |
| `f.phone` | at most 32 characters | `TEXT` | text |
| `f.slug` | a to z, digits and dashes, at most 80 | `TEXT` | text |
| `f.uuid` | | `TEXT` | text, `uuid` |
| `f.int` | `bits`, `min`, `max` | `INTEGER` | number |
| `f.decimal` | **`precision`, `scale`**; `min`, `max` as text: `"0.00"` | `NUMERIC`, or `TEXT` above 15 digits | text, so that nothing is rounded |
| `f.float` | `min`, `max` | `REAL` | number |
| `f.bool` | | `INTEGER`, 0 or 1 | true or false |
| `f.date` | `min`, `max` as `"2026-01-31"` | `TEXT` | `"2026-01-31"` |
| `f.datetime` | `timezoneAware` | `TEXT`, in UTC | `"2026-01-31T12:00:00.000Z"`. A default may have an offset, and is in UTC without one |
| `f.time` | | `TEXT` | `"09:30"`, or `"09:30:15"` when there are seconds. No fractions of a second |
| `f.duration` | **`unit`**: `ms`, `seconds`, `minutes`, `hours` or `days`; `min`, `max`. The Go pages show the unit beside the number | `INTEGER` | a number of the unit |
| `f.money` | `defaultCurrency`, `allowedCurrencies`, `minMinor`, `maxMinor`, `allowNegative` | two columns | `{ amountMinor, currency }`: 12.50 is `1250` |
| `f.enum` | the enum's name first | `TEXT` | one of the values |
| `f.ref` | the entity's name first; `onDelete`: `"restrict"`, `"cascade"` or `"setNull"` | a foreign key | the key of the other record |
| `f.struct` | the struct's name first | JSON | an object |
| `f.list` | a type first, `f.list(t.string())`; `minItems`, `maxItems`, `uniqueItems` | JSON | a list |
| `f.map` | a type first; `maxEntries` | JSON | an object |
| `f.json` | `maxBytes` | JSON | anything |
| `f.file` | `acceptMimeTypes`, `maxSizeBytes` | JSON: where the file is | an object |
| `f.bytes` | `maxBytes` | `BLOB` | text, base64 |
| `f.field` | any type first, `f.field(t.string())` | | |

A decimal of up to 15 digits is stored and compared exactly. One with a higher `precision` keeps every digit, but is compared, sorted and calculated with to about 15 of them.

SQLite adds and multiplies decimals as floating-point numbers. The result is therefore rounded before it is compared, to the decimals it can have, so that 0.10 + 0.20 is 0.30: as many as the longest term of a sum, and as many as the factors of a product have together. To divide by a number such as 2, 4 or 100 gives a decimal more, or two. Other divisions may have no end, as a third has none: their results are compared by their first 15 digits, and to ten decimals. A margin of exactly 20 % is thus 0.2, while two values that differ less than that count as equal.

What is in bold must be given. There is no `f.number`: choose `f.int`, `f.decimal` or `f.money`.

**The Go target** has no form control or column for `struct`, `list`, `map`, `json`, `file` and `bytes`. They are stored, and it [says so](diagnostics.md#the-go-target) when a screen or its API should have carried one.

`caseInsensitive` compares the letters a to z only: `Å` and `å` are still two letters. That is what SQLite offers.

## Options

| Option | |
| --- | --- |
| `label` | What people read. Without it the field's name is used |
| `description`, `hint`, `placeholder` | An explanation, a line under the form field, and an example inside it |
| `required` | It must have a value |
| `nullable` | It may be emptied. A field that is not required is so already |
| `default` | The value a new record gets |
| `unique` | No two records have the same: within the tenant, when there are tenants |
| `readOnly` | People never set it. A default, a transition or the server does |
| `immutable` | Set when the record is made, never changed |
| `writeOnly` | Can be set, is never shown. An edit form says that something is stored, and leaves it alone when nothing is typed. It can be emptied through the API only |
| `detailOnly` | Left out of lists |
| `searchable`, `sortable`, `filterable` | What a list can do with it. The Go target searches text only: `searchable` is for `f.string`, `f.text` and what is made of them, such as `f.email`. None of them is for a field that is `writeOnly` or secret: whoever asks often enough would learn the value |
| `privacy` | `"public"`, `"internal"`, `"pii"`, `"sensitive"` or `"secret"`. A secret field is never sent, and never in the audit log. Neither it nor a `writeOnly` field can be the key, or what a record is known by. In an edit form it is like a `writeOnly` one. `redactPrivacyLevels` keeps the others you name out of the log |
| `validate`, `validationMessage` | A condition on the record that this field must meet, and what is said otherwise |
| `computed` | Worked out from other fields by an expression, and not stored. The Go target leaves it out |

## Types without a field

`t` makes the same types without the options of a field. They are what lists and maps are of, and what parameters and payloads have at level 1:

`t.string`, `t.text`, `t.email`, `t.url`, `t.phone`, `t.slug`, `t.uuid`, `t.int`, `t.decimal`, `t.float`, `t.bool`, `t.date`, `t.datetime`, `t.time`, `t.duration`, `t.money`, `t.enum`, `t.ref`, `t.struct`, `t.list`, `t.map`, `t.json`, `t.file`, `t.bytes`.

## Traits

A trait gives an entity an ability, with the fields it needs. Never declare those fields yourself.

| Trait | Fields | Gives |
| --- | --- | --- |
| `timestamps` | `createdAt`, `createdBy`, `updatedAt`, `updatedBy` | When, and by whom |
| `owned` | `ownerId` | The scope `own`. The owner is whoever makes the record |
| `versioned` | `version` | Two people cannot overwrite each other's changes |
| `archivable` | `archivedAt`, `archivedBy` | Archive and restore. What is archived leaves the lists |
| `auditable` | | A history of every change, on the record's page |
| `ordered` | `position` | A number to order by |
| `tenantScoped` | `tenantId` | Each record belongs to one tenant. At levels 2 and 3 this is given by itself |
| `sharedAcrossTenants` | | The opposite: all tenants see the same records, and whoever may write them changes them for every tenant. With open sign-up that includes anyone who makes a workspace, so leave `write` and `delete` out of its `access` |
| `commentable`, `attachable`, `taggable` | | Tables for comments, files and tags. The Go target has no pages for them |

## Relations

`f.ref` is what stores a reference. A relation gives the way from one entity to another a name, so that lists, pages and expressions can follow it.

| `kind` | Needs | |
| --- | --- | --- |
| `belongsTo` | `target`, `foreignKey`: a field here | Must be declared before an expression can follow the reference: `customer: { kind: "belongsTo", target: "Customer", foreignKey: "customerId" }` gives `e.field("customer", "name")` |
| `hasMany` | `target`, `foreignKey`: a field on the *other* entity | What `related` lists, and `e.count` counts |
| `hasOne` | the same. Set `unique: true` on the field | |
| `manyToMany` | `target`, `through`: the entity between them, `foreignKey`: its field that points back here; `targetKey` if there is doubt | |

Also `inverse`, `label` and `onDelete`. `onDelete` is best said on the field. `ownedByParent` describes that the children belong to the parent, and changes nothing by itself.

## Expressions

Rules, guards and assigned values are written with `e`. The result is data and not a function, so that it can become SQL, or anything else ([why](architecture.md#principles)).

```ts complete
import { e } from "fullstack-dsl-toolkit";

// The end is after the start.
export const inOrder = e.gt(e.field("endsAt"), e.field("startsAt"));

// Mine, or open to everybody, or I am the administrator.
export const visible = e.or(e.eq(e.field("ownerId"), e.ctx.actorId), e.eq(e.field("confidential"), e.lit(false)), e.ctx.isTenantAdmin);

// A path through belongsTo relations has one argument for each step.
export const customerIsActive = e.eq(e.field("customer", "active"), e.lit(true));

// Every line is paid for.
export const settled = e.eq(e.count("lines", e.eq(e.field("paid"), e.lit(false))), e.lit(0));
```

| | |
| --- | --- |
| Reading | `e.field("name")` of the record, `e.input("name")` of what was sent, `e.param("name")` of a query, `e.old("name")` and `e.next("name")` before and after a change. `e.scope<Shape>("self")` gives a reader that knows the names of a TypeScript type |
| Values | `e.lit(1)`, `e.list([…])`, `e.money(…)` |
| Who and when | `e.ctx.actorId`, `e.ctx.tenantId`, `e.ctx.teamId`, `e.ctx.departmentId`, `e.ctx.isAuthenticated`, `e.ctx.isTenantAdmin`, `e.ctx.now`, `e.ctx.today`, `e.ctx.locale`; `e.hasRole("name")`, `e.hasPermission("name")` |
| Comparing | `e.eq`, `e.neq`, `e.lt`, `e.lte`, `e.gt`, `e.gte`, `e.inList`, `e.isNull`, `e.isNotNull` |
| Text | `e.contains`, `e.startsWith`, `e.endsWith`, `e.matches`, `e.length`, `e.lower`, `e.upper`, `e.trim` |
| Combining | `e.and`, `e.or`, `e.not`, `e.ifElse`, `e.coalesce` |
| Counting | `e.add`, `e.sub`, `e.mul`, `e.div`, `e.abs`, `e.moneyAmount`, `e.moneyCurrency` |
| Over a relation | `e.count`, `e.sum`, `e.exists` |
| Your own code | `e.call("hook", …)` |

`e.div` keeps the fraction, also between whole numbers: three divided by four is 0.75. To divide by zero gives an empty value. What a transition assigns is rounded to what the field holds: a decimal to its `scale`, an `f.int` or an `f.duration` to the nearest whole number. A half goes away from zero: 0.015 becomes 0.02, and -0.015 becomes -0.02.

A comparison with an empty value is neither true nor false, as in SQL. An invariant then lets the record pass, while a guard or an access rule says no. Where a field can be empty, ask with `e.isNull` first.

**What the Go target cannot work out:** `e.matches`, `e.old`, `e.next`, `e.param`, `e.call`, and counting over a many-to-many relation. A condition that uses one of them [denies](diagnostics.md#the-go-target).

**An invariant that needs the time or who is asking** cannot be a constraint in the database, and [is not checked](diagnostics.md#sqlite). One that only reads the record's own fields always holds, unless it uses `e.matches`.
