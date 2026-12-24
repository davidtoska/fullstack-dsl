# fullstack-dsl

Describe a business application once, in TypeScript: what it stores, who may do what, and what people see. The description is a data structure, and generators turn it into whole applications: a server, and as many clients as you need.

**The package is types, and nothing else.** `src/` holds the TypeScript types of a specification, of what a compiler makes of it, and of a generator. There is no code in it, and it is bound to no language, database or framework. Everything that *does* something is an example of how the types can be used, in `examples/`:

| Folder | Holds |
| --- | --- |
| [`src/`](https://github.com/davidtoska/fullstack-dsl/blob/main/src/index.ts) | `fullstack-dsl`: the types |
| [`examples/toolkit/`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/toolkit/index.ts) | Builders such as `defineCompactApp`, the compiler that checks a specification, and the command line |
| [`examples/generators/`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/generators/index.ts) | `go`, a whole server; `elm` and `react`, clients in the browser; `sqlite` and `openapi` |
| [`examples/apps/`](https://github.com/davidtoska/fullstack-dsl/blob/main/examples/apps/support/system.ts) | Specifications, among them one server with three clients |

Use the toolkit as it is, take the parts you like, or write your own. The rest of this page is about the toolkit.

The description says *what*, never *how*. It mentions no database, no framework and no colours. The generated files are never edited: you change the description and generate again.

It is made to be written by people and by AI agents alike. Mistakes are found while you type, or reported with the place, the reason and a suggestion.

- [What it looks like](#what-it-looks-like)
- [Start](#start)
- [Which level](#which-level)
- [Your own entities](#your-own-entities)
- [Commands](#commands)
- [Status and limits](#status-and-limits)
- [Read on](#read-on)

## What it looks like

This is a complete application:

```ts complete
import { defineFeatureApp, features } from "fullstack-dsl-toolkit";

export default defineFeatureApp({
  id: "crm",
  name: "CRM",
  locales: ["en"],
  tenants: "many",
  features: [
    features.contacts({ organization: "Organization" }),
    features.organizations(),
    features.deals({ about: ["Organization", "Contact"], currency: "EUR" }),
    features.tasks({ about: ["Contact", "Deal"] }),
    features.notes({ about: ["Contact", "Deal"] }),
  ],
});
```

What the examples make of it:

- **A web application** in one executable file: sign-up and sign-in, members and roles, lists with search and filters, a page for each record with everything that hangs on it, forms, and a sales pipeline from open to won or lost.
- **Organisations kept apart.** Everyone who signs up gets a workspace. The database itself refuses a link from one workspace into another.
- **Three roles**: administrator, member and viewer.
- **A JSON API** with the same rules, and an OpenAPI document that describes it.
- **Upgrades.** Change the description and start the new version. It backs up the database, and changes its tables without losing anything.

The pages work without JavaScript, and are in English or Norwegian.

## Start

The toolkit is a package of its own, `fullstack-dsl-toolkit`. You need [Node.js](https://nodejs.org) 22.18 or later, and [Go](https://go.dev) 1.26 or later to build the generated application.

Neither package is published yet. Get this repository, and build the toolkit once:

```bash
npm install
npm run build:toolkit
```

Then make a project of your own, beside it:

```bash
node examples/dist/examples/toolkit/cli.js init ../my-app
cd ../my-app
npm install
npm run check      # types, specification and targets; writes nothing
npm run dev        # generates the application and starts it
```

Open `http://127.0.0.1:8080` and create a workspace. You are its administrator. Then change `app.ts`, and run the last two commands again.

Not sure what to change? [Level 3](docs/level-3.md) begins where this ends. To see a larger application with data in it, run `npm run demo:helpdesk` in this repository. `npm run demo:support -- --clients elm` runs one Go server with three clients in Elm, and `--clients react` the same three in React.

## Which level

There are three ways to write a specification. Each turns into the one below it, so you can start high and go down for the part that needs it.

| | You write | Choose it when |
| --- | --- | --- |
| [**Level 3**](docs/level-3.md) `defineFeatureApp` | Which finished features, and what is different about yours | Contacts, tasks, deals, organizations or notes are part of what you need |
| [**Level 2**](docs/level-2.md) `defineCompactApp` | Your own entities, with their lifecycle, access and screens | What you make has things of its own. This is where most of the work is done |
| [**Level 1**](docs/level-1.md) `defineApp` | Everything: what is sent, every operation, every page | Something the others cannot say, and then for that part only |

You need not choose for good. A feature of your own is written at level 2. Parts at level 1 go under `extend`. `--print compact` shows any level 3 application at level 2.

If several kinds of people use the same data in different ways, such as an office and its customers, make [one server with several clients](docs/systems.md).

## Your own entities

At level 2 everything about an entity stands together. The pages, the API and the permissions follow.

```ts complete
import { defineCompactApp, f } from "fullstack-dsl-toolkit";

export default defineCompactApp({
  app: { id: "absence", name: "Absence", version: "0.1.0" },
  tenancy: "single",
  entities: {
    Request: {
      label: "Request",
      pluralLabel: "Requests",
      traits: ["owned", "timestamps", "versioned"],
      fields: {
        reason: f.string({ label: "Reason", required: true, maxLength: 140, searchable: true }),
        firstDay: f.date({ label: "First day", required: true, sortable: true }),
        lastDay: f.date({ label: "Last day", required: true }),
      },
      lifecycle: {
        initial: "asked",
        states: {
          asked: { label: "Asked", tone: "info" },
          granted: { label: "Granted", tone: "success", readOnlyRecord: true },
          refused: { label: "Refused", tone: "danger", readOnlyRecord: true },
        },
        transitions: {
          grant: { label: "Grant", from: "asked", to: "granted", permission: "decide" },
          refuse: { label: "Refuse", from: "asked", to: "refused", permission: "decide", requireReason: true },
        },
      },
      access: { read: ["own", "all"], write: ["own", "all"], decide: true },
      screens: "auto",
    },
  },
  roles: {
    admin: { label: "Administrator", admin: true },
    manager: { label: "Manager", can: { Request: { read: "all", decide: true } } },
    employee: { label: "Employee", can: { Request: { read: "own", write: "own" } } },
  },
});
```

An employee asks, and sees their own requests. A manager sees all of them, and grants or refuses with a button. [The tutorial](docs/level-2.md#growing-an-application) builds one like it step by step.

## Commands

```bash
npx fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --check --typecheck --targets ir,sqlite,openapi,go   # find every problem
npx fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --targets go                                         # generate
```

In this repository, `npm run generate -- app.ts` runs the same program without building it.

In a project `init` did not make, write `"type": "module"` in `package.json`. Otherwise Node does not read `app.ts` as a module.

| Option | |
| --- | --- |
| `--check` | Report every problem, and write nothing. Only the targets it is given are checked, and `go` is not among the default ones |
| `--typecheck` | Check the types too, with your project's own TypeScript. Node ignores them. The other problems are reported in the same run |
| `--generators` | The modules the targets come from, with commas between: a file, or a package that is installed. Every generator they export can be named in `--targets`. Without it there is only `ir` |
| `--targets` | Which of them to run, with commas between. In the toolkit: `ir`, `sqlite`, `openapi`, `go`, `elm` and `react`. By default those that make contracts, databases and documents: the first three |
| `--out` | Where to write. By default `generated` |
| `--prune` | Delete files from an earlier run that are no longer made. Files you have edited are kept |
| `--export` | Which export to use, when the module has several specifications |
| `--print` | `compact` or `spec`: show what the specification turns into at level 2 or 1, as JSON |
| `--json` | One JSON document on stdout, whatever happens. For agents and scripts |
| `--quiet`, `--debug` | Problems only; the stack of an error |
| `--version`, `--help` | |

`init <folder>` writes a first application. It takes `--level 3` or `2`, `--tenants many` or `one`, and `--system` for a server with two clients.

Exit codes: 0 fine, 1 the specification has errors, 2 wrong command or nowhere to write, 3 the specification could not be loaded, 4 a fault in fullstack-dsl.

## Status and limits

Version 0.3.0. The names of things may still change; [CHANGELOG.md](CHANGELOG.md) says when they do. The tests build the generated applications, start them, and use them over HTTP in every role. Three large open-source applications [have been written in the format](docs/comparisons.md) to see what it holds.

What the generated Go application does **not** do:

- **No email.** An administrator adds members with a temporary password. Nobody can reset a forgotten one alone.
- **No second factor** at sign-in.
- **No reference to a person.** A record has an owner, and nothing more: a task cannot be assigned to a colleague.
- **No commands, jobs, schedules, webhooks, file uploads, boards or dashboards.** You can describe them at level 1, and they become part of the contract, but nothing runs them.
- **No check for overlapping periods.** It can refuse two bookings that begin at the same time, not two that overlap.
- **One process, one SQLite file.** That is enough for many businesses, and not for all.

The Elm and React clients are smaller still: [what they do](docs/systems.md#clients-of-their-own).

What is left out is reported when you generate. It is never left out in silence.

If your application is mostly such things, or if how it looks is the point of it, this is not the right tool.

## Read on

To write a specification:

- [Level 3](docs/level-3.md): the catalogue, changing a feature, writing your own
- [Level 2](docs/level-2.md): a tutorial, and every property
- [Level 1](docs/level-1.md): the full format
- [One server, several clients](docs/systems.md)
- [Fields, traits, relations and expressions](docs/fields.md)
- [Access and tenants](docs/security.md)
- [Diagnostics](docs/diagnostics.md): every code, what it means and what to do

To run what it makes:

- [The Go target](docs/go-target.md): what it does, its API, and what it does not do yet
- [Into production](docs/production.md): TLS, settings, backup, upgrades, and a checklist

To understand it, or work on it:

- [Architecture](docs/architecture.md): principles, the IR, conventions, writing a generator
- [Comparisons](docs/comparisons.md): the helpdesk, Plane, Cal.com and Ghost in the format
- [CHANGELOG.md](CHANGELOG.md)
- [llms.txt](llms.txt), for an AI agent that writes a specification, and [AGENTS.md](https://github.com/davidtoska/fullstack-dsl/blob/main/AGENTS.md), for one that changes this repository
