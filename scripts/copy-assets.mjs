// Copies what the TypeScript compiler leaves behind: the Go runtime the `go`
// target ships with every application. Takes the output folder, when it is not dist/.
import { cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const runtime = "generators/go/runtime/";
const root = fileURLToPath(new URL("../", import.meta.url));
cpSync(join(root, "src", runtime), join(resolve(process.argv[2] ?? join(root, "dist")), runtime), { recursive: true });
