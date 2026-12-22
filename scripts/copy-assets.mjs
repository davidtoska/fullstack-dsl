// Copies what the TypeScript compiler leaves behind: the Go runtime the `go`
// target ships with every application, and the examples' data files.
import { cpSync, readdirSync } from "node:fs";
import { join } from "node:path";

const copied = [];
for (const entry of readdirSync("src", { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.name.endsWith(".ts")) continue;
  const from = join(entry.parentPath, entry.name);
  cpSync(from, join("dist", from.slice("src".length + 1)));
  copied.push(from);
}
console.log(`Copied ${copied.length} asset(s) to dist.`);
