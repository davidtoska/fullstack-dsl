# Level 3: finished features

At level 3 an application is a list of features. A feature is a complete piece of an application: its data, its pages, and who may do what. You choose which ones you want, change what does not fit, and write your own for what only you have.

- [The first fifteen minutes](#the-first-fifteen-minutes)
- [The catalogue](#the-catalogue)
- [Changing a feature](#changing-a-feature)
- [A feature of your own](#a-feature-of-your-own)
- [Roles, sign-up, plans and the menu](#roles-sign-up-plans-and-the-menu)
- [Reference](#reference)
- [Leaving the level](#leaving-the-level)

## The first fifteen minutes

`fullstack-dsl init my-app` writes a folder with an `app.ts` ([installing](../README.md#start)). It looks like this:

```ts complete
import { defineFeatureApp, features } from "fullstack-dsl-toolkit";

export default defineFeatureApp({
  id: "my-app",
  name: "My App",
  locales: ["en", "nb"],
  tenants: "many",
  features: [features.contacts(), features.tasks({ about: "Contact" })],
});
```

`npm run dev` generates the application and starts it at `http://127.0.0.1:8080`. Create a workspace there. You are its administrator, and add the others under *Members*.

What you have now:

- A list of contacts that can be searched, a page for each, and a form.
- Tasks with a due date, which can be about a contact. A contact's page lists its tasks.
- Three roles: administrator, member and viewer.
- A workspace for each organisation that signs up, kept apart in the database.
- The same operations as a JSON API, described in `openapi.json`.

Now change something. Add the organisations that contacts work for, and the sales you have with them:

```ts complete
import { defineFeatureApp, features } from "fullstack-dsl-toolkit";

export default defineFeatureApp({
  id: "my-app",
  name: "My App",
  locales: ["en", "nb"],
  tenants: "many",
  features: [
    features.contacts({ organization: "Organization" }),
    features.organizations(),
    features.deals({ about: ["Organization", "Contact"], currency: "NOK" }),
    features.tasks({ about: ["Contact", "Deal"] }),
    features.notes({ about: ["Contact", "Deal"] }),
  ],
});
```

`npm run check` tells you whether it holds together. Forget `features.organizations()`, and it says that contacts needs `Organization`, which no feature brings.

If you have already used the application, its database now differs from the specification. Going from `about: "Contact"` to a list renames the field `aboutId` to `contactId`, and `company` gives way to a reference, so the next start [asks you what to do](production.md#upgrading) with those columns. While you are only trying things out, delete `app.db` instead.

## The catalogue

Every feature gives a member the right to read and write, and a viewer the right to read. Moving a record between states counts as writing. Only the administrator deletes.

| Feature | Brings | Options |
| ------- | ------ | ------- |
| `features.contacts` | `Contact`: `name` (required), `email`, `phone`, `company` | `organization`: the entity a contact works for. `organizationId` then takes the place of `company`, and the organization's page lists its contacts |
| `features.organizations` | `Organization`: `name` (required), `website`, `email`, `phone`, `address` | none |
| `features.deals` | `Deal`: `title` (required), `value`, `expectedClose`, and the states `open`, `offered`, `won`, `lost` | `about`; `currency` of the value, by default `EUR` |
| `features.tasks` | `Task`: `title` (required), `description`, `dueDate`, and the states `open` and `done` | `about` |
| `features.notes` | `Note`: `title` (required), `text`. Newest first | `about` |

**`about`** names the entity the records are about: one of the catalogue's or your own.

- One name, `about: "Contact"`, adds the field `aboutId`.
- A list, `about: ["Contact", "Deal"]`, adds one field for each: `contactId` and `dealId`.
- The fields are optional, and can be filtered by. The page of each entity named gets a list of the records about it.

The texts of the catalogue are in English and Norwegian. In another language the application compiles, with the warning [`MISSING_TRANSLATION`](diagnostics.md#names-and-texts).

A feature can be used once in an application. There is no field for a person yet, so a task cannot be assigned to somebody.

## Changing a feature

`customizeFeature` returns a changed copy of a feature:

```ts complete
import { customizeFeature, defineFeatureApp, f, features } from "fullstack-dsl-toolkit";

const customers = customizeFeature(features.contacts(), {
  entities: {
    Contact: {
      label: "Customer",
      pluralLabel: "Customers",
      labels: { company: "Employer" },
      addFields: { vatNumber: f.string({ label: "VAT number", maxLength: 20 }) },
      dropFields: ["phone"],
      list: ["name", "company", "vatNumber"],
    },
  },
  can: { viewer: { Contact: {} } },
});

export default defineFeatureApp({ id: "shop", name: "Shop", tenants: "one", features: [customers] });
```

| Under `entities.<name>` | Does |
| --- | --- |
| `label`, `pluralLabel` | Another name for the entity, wherever people see it |
| `labels` | Other texts for fields, by field |
| `addFields` | Fields of your own. They come last in the list, the page and the form where they fit, unless you give those |
| `dropFields` | Takes fields away, also from the screens, the sorting and the related lists |
| `list`, `detail`, `form`, `filters` | Takes the place of the feature's own |

`can` says what a role may do with an entity, in place of what the feature says for the two. Above, a viewer sees no customers.

To put a field of your own in the place of one that is there, name it under both `dropFields` and `addFields`. The name `Contact` itself stays, in the API and in the database; only its texts can be changed.

## A feature of your own

```ts complete
import { defineFeature, defineFeatureApp, f, features } from "fullstack-dsl-toolkit";

const visits = defineFeature({
  name: "visits",
  needs: ["Contact"],
  entities: {
    Visit: {
      label: "Visit",
      pluralLabel: "Visits",
      traits: ["timestamps"],
      fields: {
        purpose: f.string({ label: "Purpose", required: true, maxLength: 140, searchable: true }),
        contactId: f.ref("Contact", { label: "Contact", required: true, filterable: true }),
        day: f.date({ label: "Day", required: true, sortable: true }),
      },
      access: { read: true, write: true, delete: true },
      screens: "auto",
    },
  },
  adds: {
    Contact: {
      relations: { visits: { kind: "hasMany", target: "Visit", foreignKey: "contactId" } },
      related: [{ relation: "visits", columns: ["purpose", "day"] }],
    },
  },
  can: {
    member: { Visit: { read: true, write: true } },
    viewer: { Visit: { read: true } },
  },
});

export default defineFeatureApp({ id: "field", name: "Field", tenants: "many", features: [features.contacts(), visits] });
```

- `name` is unique in the application. Problems are reported under it: `features.visits.entities.Visit.list[0]`.
- `entities` are written as at [level 2](level-2.md#an-entity). `screens: "auto"` makes the list, the page and the form from the fields.
- `enums` are the feature's own.
- `needs` names the entities of other features that yours refers to. The editor refuses a reference that leads out of the feature and is not named here.
- `adds` puts something on an entity you need: here the contact's page gets a list of visits. In a system, the list shows only where the client has the feature.
- `can` says what `member` and `viewer` may do with the feature's entities. A role left out may do nothing. The administrator may always do everything.

Put each feature in a file of its own when there are several.

## Roles, sign-up, plans and the menu

```ts complete
import { defineFeatureApp, features } from "fullstack-dsl-toolkit";

export default defineFeatureApp({
  id: "crm",
  name: "CRM",
  tenants: "many",
  features: [features.contacts(), features.deals({ about: "Contact" })],
  roles: {
    member: { label: "Employee" },
    seller: { label: "Seller", can: { Contact: { read: true }, Deal: { read: true, write: true } } },
  },
  home: "Deal",
  menu: ["Deal", { label: "Registers", items: ["Contact"] }],
  security: { passwordPolicy: { minLength: 14 }, defaultRateLimit: { requestsPerMinute: 300 } },
  limits: { seats: { counts: "users" }, contacts: { counts: "rows", entity: "Contact" } },
  plans: [
    { key: "free", label: "Free", limits: { seats: 3, contacts: 100 } },
    { key: "paid", label: "Paid", limits: { seats: 50 } },
  ],
});
```

- **`roles`** adds roles to `admin`, `member` and `viewer`. One called `member` or `viewer` changes that role: what it says about an entity takes the place of what the feature says. For `admin`, only the label and the description can be changed.
- **`tenants`** is `"many"` when each organisation has a workspace of its own, and `"one"` for a single organisation.
- **`signup`** belongs to `"many"`. `"open"`, the default, lets anyone create a workspace. `"closed"` lets only the first visitor do it. The generated application has no other way to make a second workspace, and a warning says so.
- **`limits` and `plans`** are what [a plan allows](security.md#plans-and-limits). A new workspace gets the first plan, and workspaces from before there were plans get it when you [upgrade](production.md#upgrading). The generated application cannot change it afterwards.

## Reference

| Of `defineFeatureApp` | |
| --- | --- |
| `id`, `name` | Required. The id is lower-case with dashes |
| `tenants` | Required: `"one"` or `"many"` |
| `features` | Required, in menu order. The first with a list is the start page |
| `version` | By default `0.1.0` |
| `locales` | By default `["en"]`. The first is the language the generated application is written in |
| `signup` | `"open"` or `"closed"` |
| `roles` | Further roles, or changes to those there are |
| `home`, `menu` | The start page, and the menu, by entity |
| `security` | `passwordPolicy`, `audit` and `defaultRateLimit`, as at [level 1](security.md#settings) |
| `limits`, `plans` | What is counted, and how much each plan allows. Only with `tenants: "many"` |
| `extend` | Parts written at level 1, as at [level 2](level-2.md#extend) |

One server with several clients is described in [systems.md](systems.md).

## Leaving the level

Nothing is closed off, and you need not leave all at once:

1. An entity of your own is written at level 2 already, inside `defineFeature`.
2. Commands, webhooks, jobs, pages and routes at level 1 go under `extend`.
3. `npx fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --print compact` prints the whole application as it is at level 2, as JSON. That is the argument of `defineCompactApp`, so it can be pasted into one, and it compiles to the same application. `--print spec` does the same for level 1.
