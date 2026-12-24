// Copies what the TypeScript compiler leaves behind: what the generators copy
// into every application they write, and the guides, which an application made
// by `init` refers to. Takes the output folder, when it is not examples/dist/.
import { cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = resolve(process.argv[2] ?? join(root, "examples/dist"));
for (const part of ["go/runtime", "elm/runtime", "react/runtime", "client/style.css"]) cpSync(join(root, "examples/generators", part), join(out, "examples/generators", part), { recursive: true });
for (const name of ["README.md", "llms.txt", "CHANGELOG.md", "docs"]) cpSync(join(root, name), join(out, name), { recursive: true });
