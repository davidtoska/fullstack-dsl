# Working on this repository

For AI agents, and useful to people. To *write a specification* with the library, read [llms.txt](llms.txt) instead.

## What it is

A TypeScript DSL on three levels. Level 3 (features) becomes level 2 (entities), which becomes level 1 (everything written out), which becomes the IR. **The package is types only**: `src` has no code, and everything that does something is an example in `examples`. Generators read the IR and write SQLite, OpenAPI, a Go application, and clients in Elm and React. Node runs the sources directly; nothing is built while you work.

| Folder | Holds |
| --- | --- |
| `src` | The package `fullstack-dsl`: the types of a specification, of the IR and of a generator |
| `examples/toolkit` | The package `fullstack-dsl-toolkit`: the code for those types, in the same folders (`core`, `dsl`, `compiler`), and the command line (`cli.ts`, `cli`). The levels: see [dsl/README.md](examples/toolkit/dsl/README.md) |
| `examples/generators` | `sql`, `openapi`, `go`, `elm`, `react`. What is in a `runtime` folder is copied into every application. `client` is what Elm and React share |
| `examples/apps` | Applications the tests and the demos use |
| `docs` | The guides |

[docs/architecture.md](docs/architecture.md) says why it is built this way, and what every file is for.

## Rules

- **Only types in `src`**: `interface`, `type`, `import type` and `export type`. It imports nothing from `examples`. A closed set is written `(readonly ["a", "b"])[number]`: the editor then shows the values, and not the name of the type. The types stand in `src`, and the file of the same name in `examples/toolkit` holds their code.
- **Dependencies point down.** A level imports from those below it and from `core`, never from above, the compiler or the generators. `tests/levels.test.ts` checks it.
- **Strict TypeScript that Node can run by removing the types**: no `enum`, `namespace` or parameter properties, and `.ts` in imports. `exactOptionalPropertyTypes` is on, so leave an optional property out instead of setting it to `undefined`.
- **A new property needs three things**: the type, the table in the `shapes.ts` of that level in the toolkit, and a line in `docs`. The type checker finds the table missing, and `tests/docs.test.ts` the line.
- **Report, never throw.** A wrong specification gives a diagnostic with a code, the path where the author wrote it, what is wrong and what to do. Describe the code in [docs/diagnostics.md](docs/diagnostics.md).
- **Never approximate in silence.** What a target cannot do, it reports.
- **What a specification implies is decided once**, in `examples/toolkit/compiler/resolve.ts`. Generators read `ir.resolved`.
- **The same specification gives the same bytes.** No dates, no random names, sorted keys.
- **The generated Go application**: no JavaScript, no cgo, one dependency. Every text in English *and* Norwegian, in `messages.ts`. Its rules are SQL, in the `WHERE` of the statement that reads or writes.
- **Comments say why**, in plain, whole sentences. So do the guides: short words, no selling.
- **A changed table in the generated schema** must go through the migration (`runtime/migrate.go`), since people have databases.
- **Say it in [CHANGELOG.md](CHANGELOG.md)**, breaking changes first.

## Testing

```bash
npx tsc --noEmit                         # types
npx tsc -p tsconfig.build.json --noEmit  # also what the declarations need
node --test tests/compact.test.ts        # one file
npm run test:fast                        # everything that builds no Go application
npm run test:go                          # the others
npm run test:go -- --test-shard=1/4      # a quarter of them
```

- Run the files that concern your change while you work, and both groups before you are done. `test:fast` and `test:go` can run side by side.
- Tests that build a Go application take ten seconds to a minute each. Do not run more than two such files at once on an ordinary machine: `--test-concurrency=2`.
- Put a new test that builds with Go in a file of its own, or in one that already has the application it needs. Build once, and ask many things of it.
- Without Go, the tests that need it are skipped. Look at the number skipped before you believe a green run. If Go is installed and not on `PATH`, put it there first. `GOPROXY=off GOTOOLCHAIN=local` works once its modules are downloaded.
- Never weaken a test to get through. Change what it expects only when the behaviour was meant to change, and say so in the changelog.
- The Elm clients are only compiled where Elm 0.19.3 is installed. After a change to a client's runtime, also open it: `npm run demo:support -- --clients elm`, or `react`.
- After a change to the Go runtime, generate an application and run `gofmt -l .` and `go vet ./...` in it.

## Trying things

```bash
npm run generate -- examples/apps/crm/app.ts --check --targets go
npm run generate -- examples/apps/crm/app.ts --targets go --out generated/crm
npm run demo:helpdesk                    # also demo:support, for a system; with `-- --clients elm` or `react` for clients of their own
npm run example                          # compiles the invoicing example, and shows a small generator
npm run probe -- examples/apps/crm/app.ts # how far a specification gets through every stage
```

`generated/` and `dist/` are not under version control. `npm run build` makes the package of types, and `npm run build:toolkit` the toolkit; they are only needed for the packages themselves.
