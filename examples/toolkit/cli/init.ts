import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { usageFailure } from "./failure.ts";
import { COMPILER_OPTIONS } from "./typecheck.ts";

/** `fullstack-dsl init`: a folder with a first application in it, ready to check and generate. */

export interface InitOptions {
  readonly level: 2 | 3;
  readonly tenants: "one" | "many";
  /** One server with two clients, in place of one application. */
  readonly system: boolean;
}

/** The package this command belongs to: the nearest folder above with a package.json, in the repository and when built. */
const PACKAGE_DIR = ((): string => {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "package.json")) && dirname(dir) !== dir) dir = dirname(dir);
  return dir;
})();

export function ownPackage(): { readonly version: string; readonly private?: boolean; readonly devDependencies?: Readonly<Record<string, string>> } {
  return JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")) as ReturnType<typeof ownPackage>;
}

export interface InitResult {
  readonly dir: string;
  readonly written: readonly string[];
  readonly nextSteps: readonly string[];
}

export function init(target: string, options: InitOptions): InitResult {
  const dir = resolve(target);
  const folder = basename(dir).normalize("NFC");
  // The id holds a to z only; the letters it cannot hold are written with those that stand for them.
  const plain = folder.toLowerCase().replaceAll("æ", "ae").replaceAll("ø", "o").normalize("NFD").replace(/\p{M}/gu, "");
  const id = plain.replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "") || "my-app";
  const own = ownPackage();
  // Until the library is in a registry, the only reference that resolves is to the copy that is running.
  const reference = own.private === true ? `file:${PACKAGE_DIR.replaceAll("\\", "/").replace(/\/$/, "")}` : `^${own.version}`;

  const files: Readonly<Record<string, string>> = {
    "package.json": `${JSON.stringify(packageJson(id, reference, own.devDependencies?.["typescript"] ?? "^5.8.3"), null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ["*.ts"] }, null, 2)}\n`,
    "app.ts": appModule(id, nameOf(folder), options),
    ".gitignore": GITIGNORE,
    "AGENTS.md": agents(options, reference),
  };
  const taken = Object.keys(files).filter((name) => existsSync(join(dir, name)));
  if (taken.length > 0) throw usageFailure("INIT_WOULD_OVERWRITE", target, `${dir} already has ${taken.join(", ")}. Nothing was written.`, "Name a new or empty folder.");

  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, "utf8");
  return {
    dir,
    written: Object.keys(files),
    nextSteps: [
      ...(own.private === true && !existsSync(join(PACKAGE_DIR, "dist/examples/toolkit/index.js")) ? [`npm run build:toolkit --prefix "${dirname(PACKAGE_DIR)}"   # once: the library has not been built yet`] : []),
      `cd "${target}"`,
      "npm install",
      "npm run check      # types, specification and targets; writes nothing",
      "npm run dev        # generates the application and starts it (needs Go)",
    ],
  };
}

const packageJson = (id: string, reference: string, typescript: string): object => ({
  name: id,
  version: "0.1.0",
  private: true,
  type: "module",
  scripts: {
    check: "fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --check --typecheck --targets ir,sqlite,openapi,go",
    generate: "fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --targets ir,sqlite,openapi,go",
    dev: "fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --targets go --quiet && cd generated/app && go run .",
  },
  dependencies: { "fullstack-dsl-toolkit": reference },
  devDependencies: { typescript },
});

const GITIGNORE = `node_modules/

# generated/ is worth committing: a change to app.ts then shows what it did.
# The database, its backups and the program built from it are not.
*.db
*.db-shm
*.db-wal
*.bak
*.exe
generated/app/app
`;

// ---------------------------------------------------------------------------
// app.ts
// ---------------------------------------------------------------------------

/** What people read, so every letter is kept: "crm-for-ås" is "Crm For Ås". */
const nameOf = (folder: string): string => {
  const words = folder.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2").split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => word !== "");
  return words.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(" ") || "My App";
};

function appModule(id: string, name: string, options: InitOptions): string {
  const write = options.level === 3 ? (options.system ? featureSystem : featureApp) : options.system ? compactSystem : compactApp;
  return write(id, name, options.tenants);
}

const TENANTS = {
  many: "Anyone can sign up and gets a workspace of their own. `one` is for a single organisation.",
  one: "A single organisation. With `many`, anyone can sign up and gets a workspace of their own.",
} as const;

type Write = (id: string, name: string, tenants: InitOptions["tenants"]) => string;

const featureApp: Write = (id, name, tenants) => `import { defineFeatureApp, features } from "fullstack-dsl-toolkit";

/** ${name}, put together from finished features. Run \`npm run check\` after a change. */
export default defineFeatureApp({
  id: "${id}",
  name: ${JSON.stringify(name)},
  // The first language is the default.
  locales: ["en", "nb"],
  // ${TENANTS[tenants]}
  tenants: "${tenants}",
  // In menu order. Each brings its data, its pages and what the roles
  // (admin, member, viewer) may do. Write your own with defineFeature.
  features: [features.contacts(), features.tasks({ about: "Contact" })],
});
`;

const featureSystem: Write = (id, name, tenants) => `import { defineFeatureClient, defineFeatureServer, defineFeatureSystem, features } from "fullstack-dsl-toolkit";

/** The server: which features there are. It owns the data and decides who may do what. */
const server = defineFeatureServer({
  id: "${id}",
  name: ${JSON.stringify(name)},
  // The first language is the default.
  locales: ["en", "nb"],
  // ${TENANTS[tenants]}
  tenants: "${tenants}",
  features: [features.contacts(), features.tasks({ about: "Contact" })],
});

/** The whole office: everything there is. */
const office = defineFeatureClient(server, {
  label: { en: "Office", nb: "Kontor" },
  platform: "web",
  roles: ["admin", "member"],
  features: ["contacts", "tasks"],
});

/** For looking up what to do next. A viewer changes nothing, so there are no forms. */
const field = defineFeatureClient(server, {
  label: { en: "Field", nb: "Felt" },
  platform: "mobile",
  roles: ["viewer"],
  features: ["tasks"],
});

/** Run \`npm run check\` after a change. */
export default defineFeatureSystem({ server, clients: { office, field } });
`;

const tenancy = (tenants: InitOptions["tenants"]): string => `// ${tenants === "many" ? "Anyone can sign up and gets a workspace of their own." : "A single organisation, with nothing between its members but their roles."}
  tenancy: ${tenants === "many" ? '{ mode: "sharedSchema", allowSelfServiceSignup: true }' : '"single"'},`;

const head = (id: string, name: string, tenants: InitOptions["tenants"]): string => `  app: { id: "${id}", name: ${JSON.stringify(name)}, version: "0.1.0" },
  // Every text is written in each language, and the first one listed is the default.
  i18n: { defaultLocale: "en", supportedLocales: ["en", "nb"] },
  ${tenancy(tenants)}
`;

const ENTITY = `    Project: {
      label: { en: "Project", nb: "Prosjekt" },
      pluralLabel: { en: "Projects", nb: "Prosjekter" },
      // Who made it, and when it was created and changed.
      traits: ["owned", "timestamps"],
      displayField: "name",
      fields: {
        name: f.string({ label: { en: "Name", nb: "Navn" }, maxLength: 120, required: true, searchable: true, sortable: true }),
        description: f.text({ label: { en: "Description", nb: "Beskrivelse" }, maxLength: 2000 }),
        dueDate: f.date({ label: { en: "Due date", nb: "Frist" }, sortable: true }),
      },
      // Adds the field "status", and a button for each transition.
      lifecycle: {
        initial: "active",
        states: {
          active: { label: { en: "Active", nb: "Aktivt" }, tone: "info" },
          done: { label: { en: "Done", nb: "Ferdig" }, tone: "success" },
        },
        transitions: {
          finish: { label: { en: "Finish", nb: "Fullfør" }, from: "active", to: "done" },
          reopen: { label: { en: "Reopen", nb: "Gjenåpne" }, from: "done", to: "active" },
        },
      },
      // The scopes each permission can be given with; the roles below say who has which.
      access: { read: ["own", "all"], write: ["own", "all"] },
`;

const SCREENS = (indent: string): string =>
  ['list: ["name", "status", "dueDate"],', 'filters: ["status"],', 'detail: ["description", "dueDate", "createdAt"],', 'form: ["name", "description", "dueDate"],'].map((line) => `${indent}${line}\n`).join("");

const ROLES = `  roles: {
    admin: { label: { en: "Administrator", nb: "Administrator" }, admin: true },
    member: { label: { en: "Member", nb: "Medlem" }, can: { Project: { read: "all", write: "own" } } },
  },
`;

const compactApp: Write = (id, name, tenants) => `import { defineCompactApp, f } from "fullstack-dsl-toolkit";

/** ${name}. The API, the pages and the permissions follow from each entity. Run \`npm run check\` after a change. */
export default defineCompactApp({
${head(id, name, tenants)}
  entities: {
${ENTITY}      // The screens: columns of the list, fields of the record's page and of the form.
${SCREENS("      ")}    },
  },

${ROLES}});
`;

const compactSystem: Write = (id, name, tenants) => `import { defineCompactClient, defineCompactServer, defineCompactSystem, f } from "fullstack-dsl-toolkit";

/** The server: what there is, how it changes, and who may do what with it. No screens. */
const server = defineCompactServer({
${head(id, name, tenants)}
  entities: {
${ENTITY}    },
  },

${ROLES}});

/** For those who run things: every column, and the form. */
const office = defineCompactClient(server, {
  label: { en: "Office", nb: "Kontor" },
  platform: "web",
  roles: ["admin", "member"],
  screens: {
    Project: {
${SCREENS("      ")}    },
  },
});

/** The same projects, for looking something up on the way. */
const pocket = defineCompactClient(server, {
  label: { en: "Pocket", nb: "Lomme" },
  platform: "mobile",
  roles: ["member"],
  screens: {
    Project: { list: ["name", "status"], detail: ["description", "dueDate"] },
  },
});

/** Run \`npm run check\` after a change. */
export default defineCompactSystem({ server, clients: { office, pocket } });
`;

// ---------------------------------------------------------------------------
// AGENTS.md
// ---------------------------------------------------------------------------

const agents = ({ level, system }: InitOptions, reference: string): string => `# Working on this application

\`app.ts\` describes the whole application with [fullstack-dsl](node_modules/fullstack-dsl-toolkit/dist/README.md), at level ${level}${system ? ", as one server with several clients" : ""}. Everything below \`generated/\` is made from it: change \`app.ts\`, never the generated files.
${existsSync(join(PACKAGE_DIR, "dist/llms.txt")) ? "\nEverything that can be written in it: [llms.txt](node_modules/fullstack-dsl-toolkit/dist/llms.txt).\n" : ""}
## The loop

1. Change \`app.ts\`.
2. \`npm run check\` reports type errors, mistakes in the specification, and what the targets cannot build. It writes nothing. Repeat until it is clean.
3. \`npm run generate\` writes the result. \`npm run dev\` also starts the application (needs Go).

For output to read by program: \`npx fullstack-dsl app.ts --generators fullstack-dsl-toolkit/generators --check --typecheck --targets ir,sqlite,openapi,go --json\`. It prints one JSON document, whatever happens. Each diagnostic has \`severity\`, \`code\`, \`path\` (where in the specification), \`message\` and often a \`hint\`; one that is about a place in a file also has \`file\` and \`line\`.

| Exit code | Meaning |
| --------- | ------- |
| 0 | Fine; warnings are possible |
| 1 | The specification has errors: fix \`app.ts\` |
| 2 | The command was wrong, or the output could not be written |
| 3 | \`app.ts\` could not be loaded: fix the line that is named |
| 4 | An error in fullstack-dsl itself; \`--debug\` shows the stack |

## Good to know

- \`--check\` only answers for the targets it is given, so keep \`go\` in the list.
- \`npx fullstack-dsl app.ts --print ${level === 3 ? "compact" : "spec"}\` shows what the conventions made of \`app.ts\`, one level down${level === 3 ? "; `--print spec` shows all of it" : ""}.
- Node runs \`app.ts\` by removing its types: no \`enum\` or \`namespace\`, and relative imports end in \`.ts\`.
- Every text for people is written in both languages: \`{ en: "...", nb: "..." }\`.
${reference.startsWith("file:") ? "- fullstack-dsl-toolkit is not published, so package.json refers to a copy on this machine (`file:`). On another machine, change it to where the library is there.\n" : ""}`;
