import { readFileSync } from "node:fs";
import type { GeneratedFile } from "../../../src/index.ts";
import { clientGenerator, type ClientPlan, type PlanField, type PlanInput, type PlanPage } from "../client/plan.ts";
import { clientFiles } from "../client/files.ts";

/**
 * A browser application in Elm for each client, against the JSON API.
 *
 * As with the Go target there are two parts: the runtime (`Main.elm`,
 * `Api.elm`, `Plan.elm`), which is the same everywhere, and `App.elm`, which
 * holds what the specification decides as one Elm value.
 */

const RUNTIME = new URL("./runtime/src/", import.meta.url);

/** The version of the compiler, which Elm wants an application to name exactly. */
const ELM_VERSION = "0.19.3";

const elmJson = {
  type: "application",
  "source-directories": ["src"],
  "elm-version": ELM_VERSION,
  dependencies: {
    direct: { "elm/browser": "1.0.2", "elm/core": "1.0.5", "elm/html": "1.0.1", "elm/http": "2.0.0", "elm/json": "1.1.4", "elm/url": "1.0.0" },
    indirect: { "elm/bytes": "1.0.8", "elm/file": "1.0.5", "elm/time": "1.0.0", "elm/virtual-dom": "1.0.6" },
  },
  "test-dependencies": { direct: {}, indirect: {} },
};

// ---------------------------------------------------------------------------
// The plan as an Elm value
// ---------------------------------------------------------------------------

/** Elm has its own way to write a character by its number, and knows fewer escapes than JSON. */
const text = (value: string): string => `"${value.replace(/[\\"\u0000-\u001f\u007f\u2028\u2029]/g, (c) => (c === "\n" ? "\\n" : c === '"' || c === "\\" ? `\\${c}` : `\\u{${c.charCodeAt(0).toString(16).padStart(4, "0")}}`))}"`;
const bool = (value: boolean): string => (value ? "True" : "False");
const list = (items: readonly string[]): string => (items.length === 0 ? "[]" : `[ ${items.join(", ")} ]`);
const record = (fields: Readonly<Record<string, string>>): string => `{ ${Object.entries(fields).map(([name, value]) => `${name} = ${value}`).join(", ")} }`;
const maybe = <T>(value: T | null, write: (value: T) => string): string => (value === null ? "Nothing" : `Just ${write(value)}`);
const texts = <T extends object>(value: T): string => record(Object.fromEntries(Object.entries(value).map(([name, part]) => [name, text(String(part))])));
const pair = ([a, b]: readonly [string, string]): string => `( ${text(a)}, ${text(b)} )`;

const KINDS = { text: "Text", multiline: "Multiline", number: "Number", decimal: "Decimal", bool: "Bool", date: "Date", datetime: "DateTime", time: "Time", enum: "Enum", ref: "Ref", money: "Money" } as const;

const field = (f: PlanField): string => record({ name: text(f.name), label: text(f.label), kind: KINDS[f.kind], choices: list(f.choices.map((c) => pair([c.value, c.label]))), lookup: maybe(f.lookup, texts) });
const input = (i: PlanInput): string => record({ field: field(i), required: bool(i.required), initial: text(i.initial), from: text(i.from) });

function view(v: PlanPage["view"]): string {
  switch (v.kind) {
    case "list":
      return `ListView ${record({ title: text(v.title), endpoint: text(v.endpoint), key: text(v.key), offset: bool(v.offset), search: bool(v.search), columns: list(v.columns.map(field)), filters: list(v.filters.map(field)), empty: text(v.empty), open: text(v.open), create: maybe(v.create, texts) })}`;
    case "detail":
      return `DetailView ${record({
        endpoint: text(v.endpoint),
        titleField: text(v.titleField),
        fields: list(v.fields.map(field)),
        state: maybe(v.state, field),
        edit: maybe(v.edit, texts),
        transitions: list(v.transitions.map((t) => record({ endpoint: text(t.endpoint), label: text(t.label), from: list(t.from.map(text)), permission: text(t.permission), confirm: text(t.confirm), inputs: list(t.inputs.map(input)) }))),
      })}`;
    case "form":
      return `FormView ${record({ title: text(v.title), endpoint: text(v.endpoint), edits: bool(v.edits), inputs: list(v.inputs.map(input)), carried: list(v.carried.map(pair)), version: { body: "InBody", header: "InHeader", none: "NoVersion" }[v.version], submit: text(v.submit), back: text(v.back) })}`;
  }
}

const app = (plan: ClientPlan): string => `module App exposing (plan)

{-| Generated from the specification. Change that, and generate again.
-}

import Plan exposing (Kind(..), Plan, Version(..), View(..))


plan : Plan
plan =
    { title = ${text(plan.title)}
    , roles = ${list(plan.roles.map(text))}
    , home = ${text(plan.home)}
    , menu =
        ${list(plan.menu.map(texts))}
    , pages =
        [ ${plan.pages.map((page) => record({ path: text(page.path), permission: text(page.permission), view: view(page.view) })).join("\n        , ")}
        ]
    , words =
        ${texts(plan.words)}
    }
`;

const runtime = (name: string): GeneratedFile => ({ path: `src/${name}`, content: readFileSync(new URL(name, RUNTIME), "utf8").replace(/\r\n/g, "\n"), mode: "overwrite" });

export const elmGenerator = clientGenerator("elm", "A browser application in Elm for each client, against the JSON API.", (plan) => [
  { path: "elm.json", content: `${JSON.stringify(elmJson, null, 4)}\n`, mode: "overwrite" },
  runtime("Main.elm"),
  runtime("Api.elm"),
  runtime("Plan.elm"),
  { path: "src/App.elm", content: app(plan), mode: "overwrite" },
  ...clientFiles(plan, {
    body: '<script src="config.js"></script>\n<script src="elm.js"></script>\n<script src="start.js"></script>',
    build: "elm make src/Main.elm --optimize --output=elm.js",
    language: "Elm",
  }),
  { path: "start.js", content: "Elm.Main.init({ flags: window.API_ORIGIN });\n", mode: "overwrite" },
]);
