// Removes what the last build wrote, so that a file that was renamed or removed
// in src/ does not live on in the package. Anything else in dist/ is left alone.
import { rmSync } from "node:fs";

for (const entry of ["compiler", "core", "dsl", "generators", "cli", "cli.js", "cli.d.ts", "index.js", "index.d.ts", "toolkit.js", "toolkit.d.ts"]) {
  rmSync(new URL(`../dist/${entry}`, import.meta.url), { recursive: true, force: true });
}
