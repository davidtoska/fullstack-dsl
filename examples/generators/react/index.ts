import { readFileSync } from "node:fs";
import type { GeneratedFile } from "../../../src/index.ts";
import { clientFiles } from "../client/files.ts";
import { clientGenerator } from "../client/plan.ts";

/**
 * A browser application in React and TypeScript for each client, against the
 * JSON API. The runtime in `./runtime/src` is copied, and `app.ts` holds what
 * the specification decides.
 */

const RUNTIME = new URL("./runtime/src/", import.meta.url);

const runtime = (name: string): GeneratedFile => ({ path: `src/${name}`, content: readFileSync(new URL(name, RUNTIME), "utf8").replace(/\r\n/g, "\n"), mode: "overwrite" });

const json = (path: string, value: unknown): GeneratedFile => ({ path, content: `${JSON.stringify(value, null, 2)}\n`, mode: "overwrite" });

export const reactGenerator = clientGenerator("react", "A browser application in React and TypeScript for each client, against the JSON API.", (plan) => [
  json("package.json", {
    name: plan.name === "" ? "client" : `client-${plan.name}`,
    private: true,
    type: "module",
    scripts: { check: "tsc", build: "tsc && esbuild src/main.tsx --bundle --minify --jsx=automatic --outfile=app.js" },
    dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
    devDependencies: { "@types/react": "^19.0.0", "@types/react-dom": "^19.0.0", esbuild: "^0.28.0", typescript: "^5.8.3" },
  }),
  json("tsconfig.json", {
    compilerOptions: { target: "ES2023", lib: ["ES2023", "DOM", "DOM.Iterable"], module: "ESNext", moduleResolution: "bundler", jsx: "react-jsx", strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, noEmit: true, skipLibCheck: true },
    include: ["src"],
  }),
  runtime("main.tsx"),
  runtime("api.ts"),
  runtime("plan.ts"),
  { path: "src/app.ts", content: `import type { Plan } from "./plan";\n\n/** Generated from the specification. Change that, and generate again. */\nexport const plan: Plan = ${JSON.stringify(plan, null, 2)};\n`, mode: "overwrite" },
  ...clientFiles(plan, { body: '<div id="root"></div>\n<script src="config.js"></script>\n<script src="app.js"></script>', build: "npm install\nnpm run build", language: "React and TypeScript" }),
]);
