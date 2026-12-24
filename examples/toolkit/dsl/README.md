# The three levels

Each level compiles to the one below it. Only level 1 goes on to the IR and the generators. How to write each of them: [level 3](../../../docs/level-3.md), [level 2](../../../docs/level-2.md), [level 1](../../../docs/level-1.md).

```text
level-3-features   defineFeatureApp(...)   finished features, a few lines each
        │  expand.ts
        ▼
level-2-compact    defineCompactApp(...)   entities; DTOs, permissions, views and routes follow
        │  expand.ts
        ▼
level-1-spec       defineApp(...)          everything spelled out
        │
        ▼
../compiler  ->  AppIR  ->  ../../generators
```

| Level | You write | Already decided |
| ----- | --------- | --------------- |
| 3 | Which features, one tenant or many, and what is different about yours | Three roles (`admin`, `member`, `viewer`), sign-in, shared database, and what each feature contains |
| 2 | Entities with lifecycle, access and screens | Names, DTOs, resource operations, routes, forms |
| 1 | Every part | Nothing beyond the format itself |

## One server, several clients

Every level can be written as one application (`define...App`) or as a system: `define...Server`, one `define...Client(server, ...)` per client, and `define...System`. The server owns data, logic and access, down to who may see or set a single field (`fieldAccess`). A client owns its screens. How it looks belongs in neither.

Put each client in a file of its own, as in `examples/apps/support/clients/`. Its type is computed from the server it is given, so a name the server does not have is an error where it is written.

## Where does it go?

- **A finished feature** (contacts, tasks, ...): one file in `level-3-features/features/`, exported from its `index.ts`. It is written in level 2 terms, with every text in `en` and `nb`.
- **Another way to change a finished feature**: `level-3-features/customize.ts`.
- **A convention** that saves writing for any entity: `level-2-compact/`.
- **Something no application could express before**: `level-1-spec/`, and then the compiler and the generators.

## Rules

- A level imports from the levels below it and from `core/`, never from above, nor from the compiler or the generators. `tests/levels.test.ts` checks this.
- Levels 2 and 3 have the same files: `types.ts` (what is written, in `src`), `shapes.ts` (the same as a table, checked at run time), `check.ts` (what the editor compares), `expand.ts` and `expand-system.ts` (one level down), `index.ts` (the `define...` functions).
- The types of each level are in `src/dsl`, in files of the same names. Here is their code.
- A property added to a type is added to the table in `shapes.ts` too. The type checker says so if it is not.
- Every expansion records where each part came from, so an error is reported where the author wrote it, whatever the level.
- There is always a way down: `extend` takes level 1 parts on both upper levels, and `defineFeature` takes level 2 entities on level 3.
